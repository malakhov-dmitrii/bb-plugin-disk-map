import assert from "node:assert/strict";
import { test } from "node:test";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { Watch } from "./watch.ts";

// Exercise the stream consumer independently of fseventsd availability.
function fixture(t, root = "/", ignore = "/Users/Me/cache", since) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill: t.mock.fn(),
  });
  t.mock.method(childProcess, "spawn", (file, args, options) => {
    assert.ok(file.endsWith("/events"));
    assert.deepEqual(args, since ? [root, since] : [root]);
    assert.equal(options.stdio[0], "pipe");
    return child;
  });
  const log = [];
  const record =
    (name) =>
    (...args) =>
      log.push([name, ...args]);
  const watcher = new Watch(root, ignore, since, {
    ready: record("ready"),
    batch: record("batch"),
    reset: record("reset"),
    offline: record("offline"),
    history: record("history"),
  });
  t.after(() => watcher.close());
  const push = (...fields) => child.stdout.write(JSON.stringify(fields) + "\n");
  const change = (path, id = "51") => push("change", id, path, 0x10100);
  return { watcher, log, child, push, change, tick: (ms) => t.mock.timers.tick(ms) };
}

test("Mac root maps Data firmlinks, ignores cache and skipped mount trees with path boundaries", (t) => {
  const { log, push, change, tick } = fixture(t);
  push("ready", "50");
  for (const path of [
    "/home",
    "/dev/x",
    "/Volumes/Backup",
    "/System/Volumes/VM/swap",
    "/System/Volumes/Data/Volumes/Backup",
    "/Users/Me/cache",
    "/System/Volumes/Data/Users/Me/cache/wal",
  ]) {
    change(path);
  }
  tick(3000);
  assert.deepEqual(log, [["ready", "50"]]);
  change("/System/Volumes/Data/Users/Me/cache-other/movie", "52");
  change("/Users/Me/cache-other/movie", "53");
  change("/System/Volumes/Data/private/tmp/new", "54");
  change("/development/./assets//", "55");
  tick(500);
  assert.deepEqual(log.slice(1), [
    ["batch", ["/Users/Me/cache-other/movie", "/private/tmp/new", "/development/assets"], "55"],
  ]);
});

test("replay flushes changes before history, even when ready has a newer ID", (t) => {
  const { log, push, change, tick } = fixture(t, "/Users/Me", "/Users/Me/cache", "41");
  push("ready", "60");
  change("/Users/MeToo/other", "42");
  change("/Users/Me/../Other/item", "43");
  change("/Users/Me/a", "44");
  change("/System/Volumes/Data/Users/Me/b", "45");
  push("history", "59");
  assert.deepEqual(log, [["ready", "60"], ["batch", ["/Users/Me/a", "/Users/Me/b"], "45"], ["history"]]);
  change("/Users/Me/a", "18446744073709551612");
  change("/Users/Me/a", "18446744073709551613");
  tick(500);
  assert.deepEqual(log.at(-1), ["batch", ["/Users/Me/a"], "18446744073709551613"]);
});

test("Unicode-equivalent root and cache; preserve root spelling and external volume selection", (t) => {
  const root = "/Volumes/Café";
  const { log, push, change, tick } = fixture(t, root, root + "/Кэш");
  push("ready", "50");
  change(root.normalize("NFD") + "/Кэш/data");
  change("/Volumes/Other/foo");
  change(root.normalize("NFD") + "/книга");
  tick(500);
  assert.deepEqual(log.at(-1), ["batch", [root + "/книга"], "51"]);
});

test("continuous traffic flushes within two seconds; closing suppresses queued work", (t) => {
  const { log, push, change, tick, watcher, child } = fixture(t);
  push("ready", "50");
  for (let i = 0; i < 20; ++i) {
    change("/Users/Me/a", String(51 + i));
    tick(100);
  }
  assert.deepEqual(log, [
    ["ready", "50"],
    ["batch", ["/Users/Me/a"], "70"],
  ]);
  change("/private/tmp/b");
  watcher.close();
  watcher.close();
  push("reset", "0");
  child.emit("close", 1);
  tick(5000);
  assert.equal(log.length, 2);
  assert.equal(child.stdin.writableEnded, true);
  assert.equal(child.kill.mock.callCount(), 1);
});

test("reset invalidates exactly once and cancels pending changes", (t) => {
  const { log, push, change, tick, child } = fixture(t);
  push("ready", "50");
  change("/Users/Me/a");
  push("reset", "0");
  push("reset", "3");
  child.emit("close", 1);
  tick(5000);
  assert.deepEqual(log, [["ready", "50"], ["reset", false]]);
});

test("reset tells an overflow of the stream from a loss that the history does not hold", (t) => {
  const { log, push } = fixture(t);
  push("ready", "50");
  push("reset", "60", 3);
  assert.deepEqual(log, [["ready", "50"], ["reset", true]]);
});
for (const flags of [1, 5, 7, 11, 35])
  test("reset with flags " + flags + " is a real gap", (t) => {
    const { log, push } = fixture(t);
    push("ready", "50");
    push("reset", "60", flags);
    assert.deepEqual(log, [["ready", "50"], ["reset", false]]);
  });

test("error before ready is offline, never a successful sync", (t) => {
  const { log, child, tick } = fixture(t);
  child.emit("error", Error("no cursor"));
  child.emit("close", 1);
  tick(15000);
  assert.deepEqual(log, [["offline"]]);
});

test("a hung startup cannot claim to be live", (t) => {
  const { log, push, tick } = fixture(t);
  tick(10001);
  push("ready", "50");
  assert.deepEqual(log, [["offline"]]);
});

test("missing history marker never acknowledges replay, even after receiving changes", (t) => {
  const { log, push, change, tick } = fixture(t, "/private/tmp", "", "1");
  push("ready", "50");
  change("/private/tmp/new", "42");
  tick(500);
  tick(30000);
  push("history", "50");
  assert.deepEqual(log, [["ready", "50"], ["batch", ["/private/tmp/new"], "42"], ["offline"]]);
});

test("stream failure delivers valid queued paths then reports offline exactly once", (t) => {
  const { log, push, change, child, tick } = fixture(t);
  push("ready", "50");
  change("/private/tmp/x");
  child.stdout.write("broken JSON\n");
  child.emit("close", 1);
  tick(3000);
  assert.deepEqual(log, [["ready", "50"], ["batch", ["/private/tmp/x"], "51"], ["offline"]]);
});
