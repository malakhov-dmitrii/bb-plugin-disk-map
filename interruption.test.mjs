import assert from "node:assert/strict";
import childProcess, { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { DiskIndex } from "./indexer.ts";

test("an interrupted directory open never publishes a smaller map or an incomplete batch", async (t) => {
  const dir = mkdtempSync("/private/tmp/disk-map-eintr-");
  let index;
  t.after(() => {
    index?.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  const path = join(dir, "root");
  mkdirSync(join(path, "nested"), { recursive: true });
  mkdirSync(join(path, "other"));
  writeFileSync(join(path, "nested", "file"), Buffer.alloc(8192));
  // Compile a private scanner with a deterministic interrupted open. Only this
  // translation unit sees the substitute, the shipping binary has no test flag.
  const probe = join(dir, "catalog");
  execFileSync("clang++", ["-std=c++17", "-pthread", "-x", "c++", "-", "-o", probe], {
    cwd: fileURLToPath(new URL(".", import.meta.url)),
    input: `
      #include <fcntl.h>
      #include <cerrno>
      #include <cstdlib>
      #include <cstring>
      static int interrupted(int fd, const char *name, int flags) {
          static int left = std::atoi(std::getenv("INTERRUPT_COUNT"));
          if (!std::strcmp(name, "nested") && left-- > 0) { errno = EINTR; return -1; }
          return openat(fd, name, flags);
      }
      #define openat interrupted
      #include "catalog.cpp"
    `,
  });
  const env = (count) => ({ ...process.env, INTERRUPT_COUNT: String(count) });
  const run = (count, ...args) =>
    spawnSync(probe, [path, ...args], { env: env(count), input: "nested\0" });
  for (const arg of [["--threads", "1"], ["--batch"]]) {
    const expected = run(0, ...arg);
    assert.equal(expected.status, 0);
    assert.ok(expected.stdout.includes("file"));
    assert.deepEqual(run(1, ...arg).stdout, expected.stdout);
    assert.equal(run(2, ...arg).status, 2);
  }

  const spawn = childProcess.spawn;
  let faults = 0;
  const streams = [];
  const mock = t.mock.method(childProcess, "spawn", (file, args, opts) => {
    // Exercise the fallback catalogue's EINTR path even on a supported APFS volume.
    if (file.endsWith("/provider")) return spawn("/usr/bin/false", [], opts);
    if (file.endsWith("/catalog")) return spawn(probe, args, { ...opts, env: env(faults) });
    if (!file.endsWith("/events")) return spawn(file, args, opts);
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() {} });
    const push = (...fields) => child.stdout.write(JSON.stringify(fields) + "\n");
    streams.push({ since: args[1], push });
    queueMicrotask(() => push("ready", args[1] ? "70" : "50"));
    return child;
  });
  syncBuiltinESMExports();
  index = new DiskIndex(join(dir, "storage"));
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  const read = async (refresh = false) => {
    for (let i = 0; i < 400; i++) {
      const r = await index.browse({ path, refresh: refresh && !i });
      if (r.state !== "scanning") return r;
      await wait(10);
    }
    assert.fail("scan did not finish");
  };
  const folder = join(dir, "storage/maps-v2");
  const generation = () => JSON.parse(readFileSync(join(folder, readdirSync(folder).find((f) => f.endsWith(".json"))))).id;
  const initial = await read();
  assert.equal(initial.indexed, 4);
  const before = generation();
  faults = 2;
  const interrupted = await read(true);
  assert.equal(interrupted.stale, true);
  assert.equal(interrupted.monitoring, true);
  assert.match(interrupted.message, /macOS/);
  assert.equal(interrupted.total, initial.total);
  assert.equal(interrupted.indexed, initial.indexed);
  assert.equal(generation(), before);
  assert.deepEqual(readdirSync(folder).filter((f) => f.endsWith(".dmap")), [before + ".dmap"]);

  // HistoryDone can arrive while the scanner is still applying the last batch.
  index.dispose();
  index = new DiskIndex(join(dir, "storage"));
  assert.equal((await read()).stale, true);
  const replay = streams.at(-1);
  assert.equal(replay.since, "50");
  writeFileSync(join(path, "nested", "file"), Buffer.alloc(16384));
  writeFileSync(join(path, "other", "new"), "ok");
  replay.push("change", "60", join(path, "nested", "file"), 0x10100);
  replay.push("change", "61", join(path, "other", "new"), 0x10100);
  replay.push("history", "70");
  assert.equal((await read()).stale, true);
  const until = async (n) => {
    for (let i = 0; i < 200; i++) {
      const page = await read();
      if (page.indexed === n && page.message.includes("macOS")) return page;
      await wait(10);
    }
    assert.fail("readable folders stopped updating");
  };
  const partial = await until(5);
  assert.equal(partial.monitoring, true);
  assert.equal(partial.stale, true);
  assert.equal(partial.entries.find((f) => f.name === "nested").bytes, initial.total);
  writeFileSync(join(path, "other", "later"), "also ok");
  replay.push("change", "75", join(path, "other", "later"), 0x10100);
  await until(6);
  index.dispose();
  index = new DiskIndex(join(dir, "storage"));
  await read();
  assert.equal(streams.at(-1).since, "50", "a partial replay must not move the cursor");
  faults = 0;
  const recovered = await read(true);
  assert.equal(recovered.indexed, 6);
  assert.equal(recovered.stale, false);
  assert.ok(recovered.total > initial.total);
  assert.notEqual(generation(), before);
});
