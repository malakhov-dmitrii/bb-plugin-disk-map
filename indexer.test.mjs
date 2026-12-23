import assert from "node:assert/strict";
import test from "node:test";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readdirSync,
  readFileSync,
  rmSync,
  linkSync,
  statSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import childProcess from "node:child_process";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { DiskIndex } from "./indexer.ts";
import { Session } from "./session.ts";
import { covers } from "./snapshot.ts";

async function fixture(t) {
  const dir = mkdtempSync("/private/tmp/one-pass-");
  const path = join(dir, "data"),
    storage = join(dir, "cache");
  mkdirSync(path + "/a/b/c", { recursive: true });
  writeFileSync(path + "/a/b/c/notes", Buffer.alloc(16384, 1));
  mkdirSync(path + "/z");
  linkSync(path + "/a/b/c/notes", path + "/z/alias");
  let index = new DiskIndex(storage);
  t.after(() => {
    index.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  const read = async (p = path, refresh = false) => {
    for (let i = 0; i < 400; i++) {
      const r = await index.browse({ path: p, refresh: i === 0 && refresh });
      if (r.state !== "scanning") return r;
      await wait(10);
    }
    throw Error("scan did not finish");
  };
  const folder = storage + "/maps-v2";
  const manifest = () =>
    JSON.parse(
      readFileSync(
        join(
          folder,
          readdirSync(folder).find((file) => file.endsWith(".json")),
        ),
      ),
    );
  return {
    index,
    read,
    path,
    manifest,
    folder,
    reopen: () => {
      index.dispose();
      index = new DiskIndex(storage);
      return index;
    },
  };
}
// The page revision also reflects changes in free space on the host. Other
// processes can change it while the catalogue itself remains immutable.
async function controlFreeSpace(t, root) {
  const statfs = fs.statfs;
  const stats = await statfs(root);
  let bytes = 1024 ** 3;
  const mock = t.mock.method(fs, "statfs", async (path, ...args) =>
    path === root ? { ...stats, bavail: Math.floor(bytes / stats.bsize) } : statfs(path, ...args));
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  return (free) => { bytes = free; };
}
test("one immutable generation covers descendants, stable links, refresh and recovery", async (t) => {
  const { read, path, manifest, folder, reopen } = await fixture(t);
  await controlFreeSpace(t, path);
  const first = await read();
  assert.equal(first.state, "done");
  assert.equal(first.indexed, 7);
  assert.equal(first.issues, 0);
  const id = manifest().id;
  assert.equal(JSON.parse(readFileSync(join(folder, "root.page"), "utf8")).id, id);
  assert.equal(statSync(join(folder, id + ".dmap")).mode & 0o777, 0o600);
  assert.equal(statSync(join(folder, id + ".dmap.idx")).mode & 0o777, 0o600);
  const leftover = join(folder, "00000000-0000-4000-8000-000000000000.dmap");
  for (const suffix of ["", ".idx", ".log"]) writeFileSync(leftover + suffix, "old");
  assert.equal((await read(path + "/z")).total, 0);
  assert.equal((await read(path + "/a")).total, first.total);
  assert.equal((await read(path + "/a/b/c")).entries[0].bytes, 16384);
  assert.equal((await read()).version, first.version);
  assert.equal(manifest().id, id);
  const next = reopen();
  assert.equal(await next.resume(), path);
  const reopened = await read(path + "/a/b");
  assert.equal(reopened.total, first.total);
  assert.equal(manifest().id, id);
  for (const suffix of ["", ".idx", ".log"]) assert.ok(!existsSync(leftover + suffix));
  const fresh = await read(path, true);
  assert.equal(fresh.total, first.total);
  assert.equal((await read(path + "/z")).total, 0);
  assert.notEqual(manifest().id, id);
  assert.deepEqual(
    readdirSync(folder).filter((file) => file.startsWith(id)),
    [],
  );
});
test("a capacity change revises the page without replacing its generation", async (t) => {
  const { index, read, path, manifest } = await fixture(t);
  const change = await controlFreeSpace(t, path);
  const first = await read();
  const id = manifest().id;
  const free = 1024 ** 3 - 32 * 1024 ** 2;
  change(free);
  const future = Date.now() + 3000;
  t.mock.method(Date, "now", () => future);
  index.revision(path);
  for (let i = 0; i < 100; i++) {
    const current = await read();
    if (current.volume?.free === free) {
      assert.notEqual(current.version, first.version);
      assert.equal(manifest().id, id);
      assert.equal(current.total, first.total);
      return;
    }
    await wait(10);
  }
  assert.fail("capacity was not refreshed");
});
test("a change in a big folder reaches the map through the names of its events", async (t) => {
  const dir = mkdtempSync("/private/tmp/big-folder-");
  const path = join(dir, "data");
  mkdirSync(path + "/big", { recursive: true });
  for (let i = 0; i < 4200; i++) writeFileSync(path + "/big/f" + i, "");
  const index = new DiskIndex(join(dir, "cache"));
  t.after(() => {
    index.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  const read = async (p, done = (page) => page.state !== "scanning") => {
    for (let i = 0; i < 600; i++) {
      const page = await index.browse({ path: p });
      if (done(page)) return page;
      await wait(20);
    }
    throw Error("the map did not reach the expected state");
  };
  assert.equal((await read(path)).indexed, 4202);
  await read(path, (page) => page.monitoring);
  writeFileSync(path + "/big/f7", Buffer.alloc(70000));
  writeFileSync(path + "/big/new", Buffer.alloc(30000));
  rmSync(path + "/big/f8");
  const total = statSync(path + "/big/f7").blocks * 512 + statSync(path + "/big/new").blocks * 512;
  const page = await read(path + "/big", (page) => page.total === total && page.indexed === 4201);
  assert.deepEqual(
    page.entries.slice(0, 2).map((entry) => entry.name),
    ["f7", "new"],
  );
  assert.equal((await read(path)).total, total);
});
test("an overflow of the event stream is read again from the history, a real loss is a gap", async (t) => {
  const dir = mkdtempSync("/private/tmp/stream-overflow-");
  const path = join(dir, "data");
  mkdirSync(path);
  writeFileSync(path + "/a", Buffer.alloc(9000));
  // Only the event helper is replaced: the scanner and the index are real.
  const streams = [];
  t.mock.method(childProcess, "spawn", (file, args) => {
    assert.ok(file.endsWith("/events"));
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() {} });
    streams.push({ since: args[1], push: (...fields) => child.stdout.write(JSON.stringify(fields) + "\n") });
    return child;
  });
  const delays = Session.retryAfter;
  Session.retryAfter = [5, 5, 5];
  const index = new DiskIndex(join(dir, "cache"));
  t.after(() => {
    Session.retryAfter = delays;
    index.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  const read = async (done) => {
    for (let i = 0; i < 600; i++) {
      const page = await index.browse({ path });
      if (done(page)) return page;
      await wait(10);
    }
    throw Error("the map did not reach the expected state");
  };
  const stream = async (n) => {
    for (let i = 0; i < 600 && streams.length < n; i++) await wait(5);
    assert.equal(streams.length, n);
    return streams[n - 1];
  };
  void index.browse({ path });
  (await stream(1)).push("ready", "50");
  const first = await read((page) => page.state === "done");
  // A change is delivered, then the stream overflows: the next stream starts after that change.
  writeFileSync(path + "/b", Buffer.alloc(20000));
  streams[0].push("change", "60", path + "/b", 0x10100);
  await read((page) => page.indexed === first.indexed + 1);
  streams[0].push("reset", "61", 3);
  const second = await stream(2);
  assert.equal(second.since, "60");
  assert.equal((await read(() => true)).message, "");
  assert.equal((await read(() => true)).stale, true);
  second.push("ready", "70");
  second.push("history", "70");
  const caught = await read((page) => !page.stale);
  assert.equal(caught.monitoring, true);
  assert.equal(caught.message, "");
  // The history up to the start of the second stream was delivered: later streams start there.
  // Three more overflows in a row are read again. The next one is a gap, with a live stream after it.
  for (let n = 2; n <= 4; n++) {
    (await stream(n)).push("reset", "80", 3);
    const next = await stream(n + 1);
    assert.equal(next.since, "70");
    next.push("ready", "90");
  }
  streams[4].push("reset", "91", 3);
  assert.match((await read((page) => page.message !== "")).message, /history is missing/);
  assert.equal((await stream(6)).since, undefined);
});
test("a loss of events in the kernel is a gap at once", async (t) => {
  const dir = mkdtempSync("/private/tmp/stream-loss-");
  const path = join(dir, "data");
  mkdirSync(path);
  const streams = [];
  t.mock.method(childProcess, "spawn", (file, args) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() {} });
    streams.push({ since: args[1], push: (...fields) => child.stdout.write(JSON.stringify(fields) + "\n") });
    return child;
  });
  const index = new DiskIndex(join(dir, "cache"));
  t.after(() => {
    index.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  const read = async (done) => {
    for (let i = 0; i < 600; i++) {
      const page = await index.browse({ path });
      if (done(page)) return page;
      await wait(10);
    }
    throw Error("the map did not reach the expected state");
  };
  void index.browse({ path });
  for (let i = 0; i < 600 && !streams.length; i++) await wait(5);
  streams[0].push("ready", "50");
  await read((page) => page.state === "done");
  streams[0].push("reset", "61", 7);
  assert.match((await read((page) => page.message !== "")).message, /history is missing/);
  assert.equal(streams.length, 1);
});
test("a stopped update keeps the saved position: its events are read again after a restart", async (t) => {
  const dir = mkdtempSync("/private/tmp/stop-update-");
  const path = join(dir, "data"),
    storage = join(dir, "cache");
  mkdirSync(path, { recursive: true });
  const streams = [];
  t.mock.method(childProcess, "spawn", (file, args) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() {} });
    streams.push({ since: args[1], push: (...fields) => child.stdout.write(JSON.stringify(fields) + "\n") });
    return child;
  });
  const delay = Session.saveDelay;
  Session.saveDelay = 5;
  let index = new DiskIndex(storage);
  t.after(() => {
    Session.saveDelay = delay;
    index.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  const read = async (done) => {
    for (let i = 0; i < 1000; i++) {
      const page = await index.browse({ path });
      if (done(page)) return page;
      await wait(5);
    }
    throw Error("the map did not reach the expected state");
  };
  void index.browse({ path });
  for (let i = 0; i < 600 && !streams.length; i++) await wait(5);
  streams[0].push("ready", "50");
  await read((page) => page.state === "done");
  // A new folder big enough to show its walk. The walk is stopped.
  mkdirSync(path + "/new");
  for (let i = 0; i < 20000; i++) writeFileSync(path + "/new/f" + i, "");
  streams[0].push("change", "60", path + "/new", 0x20100);
  await read((page) => page.progress?.phase === "update");
  index.stop(path);
  await wait(100);
  index.dispose();
  index = new DiskIndex(storage);
  assert.equal(await index.resume(), path);
  void index.browse({ path });
  for (let i = 0; i < 600 && streams.length < 2; i++) await wait(5);
  assert.equal(streams[1].since, "50");
});
test("catalogue error recovery and excluded mount trees", async (t) => {
  const { read, path, manifest, folder, reopen } = await fixture(t);
  const first = await read();
  const old = manifest();
  reopen().dispose();
  writeFileSync(join(folder, old.id + ".dmap"), "broken");
  reopen();
  assert.equal((await read(path)).total, first.total);
  assert.notEqual(manifest().id, old.id);
  assert.ok(!covers("/", "/Volumes/Foo"));
  assert.ok(!covers("/", "/System/Volumes/Data/Users"));
  assert.ok(covers("/", "/Users"));
  assert.ok(!covers("/data", "/data-2"));
});
