import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const binary = fileURLToPath(new URL("./bin/events", import.meta.url));

function fixture(t) {
  const dir = mkdtempSync("/private/tmp/disk-map-events-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function launch(t, executable, args) {
  const child = spawn(executable, args, { stdio: ["pipe", "pipe", "pipe"] });
  const rows = [];
  let error = "",
    exit;
  child.stderr.on("data", (data) => (error += data));
  child.on("error", (e) => (error += e.message));
  child.on("close", (code, signal) => {
    exit = { code, signal };
  });
  createInterface({ input: child.stdout }).on("line", (line) => rows.push(JSON.parse(line)));
  t.after(() => {
    if (!exit) child.kill();
  });

  async function until(predicate, ms = 5000) {
    const deadline = Date.now() + ms;
    while (!predicate() && !exit && Date.now() < deadline) await delay(20);
    if (!predicate()) throw Error(JSON.stringify({ exit, error, rows }));
  }
  async function ready() {
    await until(() => rows.length > 0 || !!exit);
    if (!rows.length && !process.env.DISK_MAP_REQUIRE_EVENTS && /No FSEvents cursor|FSEvents unavailable/.test(error)) {
      t.skip("NOT-VERIFIED: " + error.trim());
      return null;
    }
    assert.equal(rows[0]?.[0], "ready", error);
    assert.match(rows[0][1], /^[1-9]\d*$/);
    return rows[0][1];
  }
  async function closed() {
    await until(() => !!exit, 2500);
    return exit;
  }
  return { rows, child, ready, until, closed };
}
const watch = (t, ...args) => launch(t, binary, args);

// Exercise the real callback and stdin lifeline even on a Mac whose sandbox
// cannot connect to fseventsd. This is not proof of live event delivery.
test("callback protocol, full-width IDs, invalidation flags and process lifetime", async (t) => {
  const dir = fixture(t);
  const helper = join(dir, "callback");
  const name = join(dir, 'путь"\n\\\t🍏');
  const source = `
    #define main watch_main
    #include "events.c"
    #undef main
    int main(int argc, char **argv) {
      owner = getppid();
      pthread_t guard;
      if (pthread_create(&guard, NULL, lifeline, NULL)) return 1;
      char *paths[] = {argv[1], "", "", "", "", "", ""};
      FSEventStreamEventFlags flags[] = {0x10100, 1, 2, 4, 8, 32, 16};
      FSEventStreamEventId ids[] = {UINT64_MAX - 2, 1, 2, 3, 4, 0, 6};
      events(NULL, NULL, 7, paths, flags, ids);
      pause();
      return 1;
    }
  `;
  const built = spawnSync(
    "clang",
    [
      "-I",
      fileURLToPath(new URL(".", import.meta.url)),
      "-x",
      "c",
      "-",
      "-o",
      helper,
      "-framework",
      "CoreServices",
      "-framework",
      "CoreFoundation",
    ],
    { input: source, encoding: "utf8" },
  );
  assert.equal(built.status, 0, built.stderr);
  for (const signal of [false, true]) {
    const stream = launch(t, helper, [name]);
    await stream.until(() => stream.rows.length === 7);
    assert.deepEqual(stream.rows, [
      ["change", "18446744073709551613", name, 0x10100],
      ...[1, 2, 4, 8, 32].map((flags, i) => ["reset", ["1", "2", "3", "4", "0"][i], flags]),
      ["history", "6"],
    ]);
    if (signal) stream.child.kill("SIGTERM");
    else stream.child.stdin.end();
    assert.deepEqual(await stream.closed(), signal ? { code: null, signal: "SIGTERM" } : { code: 0, signal: null });
  }
});

test("watcher rejects unsafe roots, malformed cursors and overflow", async (t) => {
  const dir = fixture(t);
  const symlink = join(dir, "symlink");
  symlinkSync(dir, symlink);
  for (const args of [["."], [symlink], [dir, ""], [dir, "-1"], [dir, "12x"], [dir, "18446744073709551616"]]) {
    const stream = watch(t, ...args);
    const { code, signal } = await stream.closed();
    assert.ok(code > 0 && !signal, JSON.stringify(args));
    assert.deepEqual(stream.rows, []);
  }
});

test("FSEvents online: exact UTF-8 file name, raw flags, exit on stdin EOF", async (t) => {
  const dir = fixture(t);
  const stream = watch(t, dir);
  const since = await stream.ready();
  if (!since) return;
  const name = join(dir, 'имя"\n\\\t🍏');
  writeFileSync(name, "demo");
  const changed = () => stream.rows.find((r) => r[0] === "change" && r[2] === name);
  await stream.until(changed);
  const [, id, , flags] = changed();
  assert.match(id, /^\d+$/);
  assert.ok(BigInt(id) > BigInt(since));
  assert.ok(Number.isInteger(flags) && flags & 0x100); // ItemCreated
  stream.child.stdin.end();
  assert.deepEqual(await stream.closed(), { code: 0, signal: null });
});

test("FSEvents replay: file created while disconnected, history marker and SIGTERM", async (t) => {
  const dir = fixture(t);
  const first = watch(t, dir);
  const since = await first.ready();
  if (!since) return;
  first.child.stdin.end();
  assert.equal((await first.closed()).code, 0);
  const name = join(dir, "offline");
  writeFileSync(name, "demo");
  await delay(1200);
  const replay = watch(t, dir, since);
  assert.ok(await replay.ready());
  await replay.until(() => replay.rows.some((r) => r[0] === "history"));
  const change = replay.rows.findIndex((r) => r[0] === "change" && r[2] === name);
  const history = replay.rows.findIndex((r) => r[0] === "history");
  assert.ok(change > 0 && change < history, JSON.stringify(replay.rows));
  assert.match(replay.rows[history][1], /^\d+$/);
  assert.ok(!replay.rows.some((r) => r[0] === "reset"));
  replay.child.kill("SIGTERM");
  assert.equal((await replay.closed()).signal, "SIGTERM");
});
