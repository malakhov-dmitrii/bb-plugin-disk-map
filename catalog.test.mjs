import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

function fixture(t) {
  const dir = fs.mkdtempSync("/private/tmp/disk-map-catalog-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const run = (...args) => spawnSync(fileURLToPath(new URL("./bin/catalog", import.meta.url)), args);
const allocated = (path) => fs.lstatSync(path).blocks * 512;

function catalog(...args) {
  return decode(run(...args));
}
function batch(root, input, ...args) {
  return spawnSync(fileURLToPath(new URL("./bin/catalog", import.meta.url)), [root, "--batch", ...args], { input });
}
function decode({ status, stdout: data, stderr, error }) {
  assert.equal(status, 0, String(error ?? stderr));
  const dirs = new Map();
  for (let p = 0; p < data.length;) {
    const end = p + 4 + data.readUInt32LE(p);
    const len = data.readUInt32LE(p + 4);
    const issues = data.readUInt32LE(p + 8);
    const bytes = Number(data.readBigUInt64LE(p + 12));
    p += 20;
    const path = data.toString("utf8", p, p + len);
    p += len;
    assert.ok(!dirs.has(path), "duplicate directory");
    const entries = new Map();
    dirs.set(path, { issues, bytes, entries });
    while (p < end) {
      const n = data.readUInt16LE(p);
      const kind = data[p + 2],
        issue = data[p + 3];
      const size = Number(data.readBigUInt64LE(p + 4));
      const id = data.readBigUInt64LE(p + 12);
      const links = data.readUInt32LE(p + 20);
      p += 24;
      const name = data.toString("utf8", p, p + n);
      p += n;
      assert.ok(name.length && !entries.has(name));
      entries.set(name, { kind, issue, size, id, links });
    }
    assert.equal(p, end);
    assert.ok(end <= data.length);
  }
  return dirs;
}
// An update block: the top bit of the path length marks a block with only the named rows.
function updates({ status, stdout: data, stderr }) {
  assert.equal(status, 0, String(stderr));
  const dirs = new Map();
  for (let p = 0; p < data.length;) {
    const end = p + 4 + data.readUInt32LE(p);
    const len = data.readUInt32LE(p + 4);
    const path = data.toString("utf8", p + 20, p + 20 + (len & 0x7fffffff));
    const rows = new Map();
    for (p += 20 + (len & 0x7fffffff); p < end;) {
      const n = data.readUInt16LE(p);
      rows.set(data.toString("utf8", p + 24, p + 24 + n), {
        kind: data[p + 2],
        issue: data[p + 3],
        size: Number(data.readBigUInt64LE(p + 4)),
        id: data.readBigUInt64LE(p + 12),
        links: data.readUInt32LE(p + 20),
      });
      p += 24 + n;
    }
    assert.equal(p, end);
    dirs.set(path, { partial: len >>> 31 === 1, rows });
  }
  return dirs;
}

test("batch refreshes only requested directories, preserving root, paths, metadata and empty folders", (t) => {
  const dir = fixture(t);
  const nested = "a/пробел\n🙂";
  fs.mkdirSync(join(dir, nested, "empty"), { recursive: true });
  fs.writeFileSync(join(dir, nested, "file"), "x");
  const all = catalog(dir);
  const request = ["", nested, "missing", nested + "/empty", nested, nested + "/file"];
  const updated = decode(batch(dir, request.join("\0") + "\0"));
  assert.deepEqual([...updated.keys()], ["", nested, nested + "/empty"]);
  for (const [path, record] of updated) assert.deepEqual(record, all.get(path));
  assert.equal(decode(batch(dir, "")).size, 0);
  assert.equal(decode(batch(dir, "missing\0")).size, 0);
  assert.equal(decode(batch(join(dir, "missing"), "\0")).size, 0);
});

test("batch skips denied, excluded, symlinked and escaping paths and continues", (t) => {
  const dir = fixture(t);
  const cache = join(dir, "cache");
  fs.mkdirSync(join(cache, "child"), { recursive: true });
  fs.mkdirSync(join(dir, "ok", "sub"), { recursive: true });
  fs.symlinkSync(join(dir, "ok"), join(dir, "link"));
  fs.mkdirSync(join(dir, "closed"), { mode: 0 });
  try {
    const paths = [
      "cache",
      "cache/child",
      "ok/../cache",
      "../",
      "..",
      "link",
      "link/sub",
      "/private/tmp",
      "./ok",
      "ok//sub",
      "ok/",
      "ok/../ok",
      "ok/sub",
    ];
    if (process.getuid() !== 0) paths.push("closed");
    const dirs = decode(batch(dir, paths.join("\0") + "\0", "--exclude", cache));
    assert.deepEqual([...dirs.keys()], ["ok/sub"]);
    assert.equal(decode(batch(cache, "\0child\0", "--exclude", cache)).size, 0);
    assert.equal(decode(batch(join(cache, "child"), "\0", "--exclude", cache)).size, 0);
  } finally {
    fs.chmodSync(join(dir, "closed"), 0o700);
  }
  assert.equal(decode(batch("/", "dev\0Volumes\0System/Volumes\0System/Volumes/Data\0home\0")).size, 0);
  assert.equal(decode(batch("/", "vOlUmEs\0system/volumes\0")).size, 0);
});

test("batch reads only the named entries of a big folder, and the whole folder when names are not enough", (t) => {
  const dir = fixture(t);
  fs.mkdirSync(join(dir, "big/sub"), { recursive: true });
  fs.mkdirSync(join(dir, "small"));
  for (let i = 0; i < 4200; i++) fs.writeFileSync(join(dir, "big", "f" + i), "");
  fs.writeFileSync(join(dir, "big/data"), Buffer.alloc(70000));
  fs.linkSync(join(dir, "big/data"), join(dir, "small/alias"));
  fs.symlinkSync("data", join(dir, "big/link"));
  const whole = decode(batch(dir, "big\0small\0"));
  // Above the limit: the named rows only, equal to the rows of a full read.
  const part = updates(batch(dir, "big\0/data\0/gone\0/link\0/data\0small\0/alias\0"));
  assert.equal(part.get("big").partial, true);
  assert.deepEqual([...part.get("big").rows.keys()], ["data", "gone", "link"]);
  for (const name of ["data", "link"]) assert.deepEqual(part.get("big").rows.get(name), whole.get("big").entries.get(name));
  assert.deepEqual(part.get("big").rows.get("gone"), { kind: 0, issue: 0, size: 0, id: 0n, links: 0 });
  assert.equal(part.get("big").rows.get("data").links, 2);
  // A small folder is read in full: every change in it is seen.
  assert.equal(part.get("small").partial, false);
  assert.deepEqual(part.get("small").rows, whole.get("small").entries);
  // The limit is an option. A second request without names asks for the whole folder.
  assert.equal(updates(batch(dir, "small\0/alias\0", "--partial", "0")).get("small").partial, true);
  assert.equal(updates(batch(dir, "big\0/data\0", "--partial", "5000")).get("big").partial, false);
  assert.equal(updates(batch(dir, "big\0/data\0big\0")).get("big").rows.size, 4203);
  assert.equal(updates(batch(dir, "big\0big\0/data\0")).get("big").rows.size, 4203);
  // A lookup by name does not see a folder the way its listing does (firmlinks, mounts): read in full.
  assert.equal(updates(batch(dir, "big\0/data\0/sub\0")).get("big").partial, false);
  // Another spelling of a stored name, or a name that is not one entry, needs the full read.
  const insensitive = fs.existsSync(join(dir, "big/DATA"));
  assert.equal(updates(batch(dir, "big\0/DATA\0")).get("big").partial, !insensitive);
  if (!insensitive) assert.equal(updates(batch(dir, "big\0/DATA\0")).get("big").rows.get("DATA").kind, 0);
  for (const name of ["..", ".", "sub/x"]) assert.equal(updates(batch(dir, "big\0/" + name + "\0")).get("big").partial, false);
  for (const request of ["/data\0", "big\0/data"]) assert.ok(batch(dir, request).status > 0);
});

test("batch rejects an unterminated request and more than 2048 records", (t) => {
  const dir = fixture(t);
  assert.equal(decode(batch(dir, "\0".repeat(2048))).size, 1);
  for (const request of ["\0".repeat(2049), "ok\0truncated"]) {
    const result = batch(dir, request);
    assert.ok(result.status > 0);
    assert.equal(result.stdout.length, 0);
  }
});

test("catalog emits one block per folder, preserves raw hard links, sparse allocations and unusual names", (t) => {
  const dir = fixture(t);
  const name = 'имя"\n\\\t🍏';
  const file = join(dir, name);
  fs.writeFileSync(file, "X");
  fs.truncateSync(file, 128 * 1024 * 1024);
  fs.mkdirSync(join(dir, "child", "empty"), { recursive: true });
  fs.linkSync(file, join(dir, "child", "alias"));
  fs.symlinkSync(dir, join(dir, "loop"));
  fs.writeFileSync(join(dir, ".hidden"), "Y");
  const dirs = catalog(dir);
  assert.deepEqual([...dirs.keys()].sort(), ["", "child", "child/empty"]);
  assert.equal(dirs.get("child/empty").entries.size, 0);
  for (const [path, folder] of dirs) {
    assert.equal(folder.issues, 0);
    assert.equal(folder.bytes, allocated(join(dir, path)));
  }
  const entries = dirs.get("").entries;
  assert.equal(entries.get("child").kind, 1);
  assert.equal(entries.get("child").size, 0);
  assert.equal(entries.get("loop").kind, 3);
  assert.equal(entries.get(".hidden").id, fs.lstatSync(join(dir, ".hidden"), { bigint: true }).ino);
  assert.deepEqual(entries.get(name), {
    kind: 2,
    issue: 0,
    size: allocated(file),
    id: fs.lstatSync(file, { bigint: true }).ino,
    links: 2,
  });
  assert.deepEqual(entries.get(name), dirs.get("child").entries.get("alias"));
});

test("nested work fans out, large batches and a deep tree have no missing or duplicate blocks", (t) => {
  const dir = fixture(t);
  const branch = join(dir, "single");
  fs.mkdirSync(branch);
  for (let i = 0; i < 1300; i++) fs.mkdirSync(join(branch, String(i)));
  fs.mkdirSync(join(branch, ...Array(80).fill("nested")), { recursive: true });
  const dirs = catalog(dir);
  assert.equal(dirs.size, 1382);
  assert.equal(dirs.get("single").entries.size, 1301);
  assert.ok([...dirs.values()].every((d) => d.issues === 0));
});

test("one worker and many workers write the same folders, and each worker flushes its last blocks", (t) => {
  const dir = fixture(t);
  for (let i = 0; i < 40; i++) {
    const branch = join(dir, "b" + i, "x", "y");
    fs.mkdirSync(branch, { recursive: true });
    for (let j = 0; j < 30; j++) fs.writeFileSync(join(branch, "f" + j), "data" + j);
    fs.mkdirSync(join(dir, "b" + i, "empty"));
  }
  const one = catalog(dir, "--threads", "1");
  assert.equal(one.size, 161);
  for (const threads of ["2", "8", "32"]) assert.deepEqual(catalog(dir, "--threads", threads), one);
  assert.deepEqual(catalog(dir), one);
});

test(
  "shallow lists directories, excluded and inaccessible folders are distinct",
  { skip: process.getuid() === 0 },
  (t) => {
    const dir = fixture(t);
    const cache = join(dir, "a", "cache");
    const closed = join(dir, "closed");
    fs.mkdirSync(cache, { recursive: true });
    fs.mkdirSync(cache + "-other");
    fs.mkdirSync(closed, { mode: 0 });
    try {
      const dirs = catalog(dir, "--exclude", cache);
      assert.deepEqual([...dirs.keys()].sort(), ["", "a", "a/cache-other", "closed"]);
      assert.equal(dirs.get("").issues, 0);
      assert.equal(dirs.get("closed").issues, 1);
      assert.equal(dirs.get("a").entries.get("cache").issue, 1);
      assert.equal(dirs.get("a").entries.get("cache-other").issue, 0);
      const top = catalog(dir, "--shallow", "--exclude", cache);
      assert.deepEqual([...top.keys()], [""]);
      assert.equal(top.get("").entries.get("closed").kind, 1);
      assert.equal(top.get("").entries.get("closed").issue, 0);
      assert.notEqual(run(closed).status, 0);
    } finally {
      fs.chmodSync(closed, 0o700);
    }
  },
);

test("shallow Mac root includes APFS firmlinks and avoids mount trees", () => {
  const dirs = catalog("/", "--shallow");
  assert.equal(dirs.size, 1);
  const entries = dirs.get("").entries;
  for (const name of ["Users", "Applications", "Library", "System", "private"]) {
    assert.equal(entries.get(name).kind, 1, name);
    assert.equal(entries.get(name).issue, 0, name);
  }
  for (const name of ["dev", "Volumes", "home"]) assert.equal(entries.get(name).issue, 1, name);
  assert.equal(catalog("/System", "--shallow").get("").entries.get("Volumes").issue, 1);
  assert.equal(catalog("/System/Volumes/Data", "--shallow").get("").entries.get("Volumes").issue, 1);
});

test("progress reports queued work, counts hard links once and ends with zero pending", (t) => {
  const dir = fixture(t);
  const folder = 'имя"\n\\\t🍏';
  fs.mkdirSync(join(dir, folder));
  fs.writeFileSync(join(dir, "first"), "x");
  fs.linkSync(join(dir, "first"), join(dir, folder, "second"));
  const result = run(dir, "--progress");
  assert.equal(result.status, 0);
  const frames = result.stderr
    .toString()
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const file = allocated(join(dir, "first"));
  const root = allocated(dir);
  assert.deepEqual(frames[0], ["progress", 3, 1, 1, root + file, ""]);
  assert.deepEqual(frames.at(-1), ["progress", 4, 2, 0, root + allocated(join(dir, folder)) + file, folder]);
  assert.equal(run(dir).stderr.length, 0);
});

test("progress shares the inode set across parallel workers and table growth", (t) => {
  const dir = fixture(t);
  const branches = Array.from({ length: 6 }, (_, i) => join(dir, String(i)));
  for (const branch of branches) fs.mkdirSync(branch);
  let bytes = 0;
  for (let i = 0; i < 300; i++) {
    const path = join(branches[0], String(i));
    fs.writeFileSync(path, "file");
    for (const branch of branches.slice(1)) fs.linkSync(path, join(branch, String(i)));
    bytes += allocated(path);
  }
  for (const folder of [dir, ...branches]) bytes += allocated(folder);
  const result = run(dir, "--progress");
  assert.equal(result.status, 0);
  const last = JSON.parse(result.stderr.toString().trim().split("\n").at(-1));
  assert.deepEqual(last.slice(0, 5), ["progress", 1807, 7, 0, bytes]);
});

test("rejects missing paths, files, symlinked roots and invalid flags", (t) => {
  const dir = fixture(t);
  const link = join(dir, "shortcut");
  fs.symlinkSync(dir, link);
  fs.mkdirSync(join(dir, "sub"));
  fs.writeFileSync(join(dir, "file"), "");
  for (const args of [
    [],
    [link],
    [join(link, "sub")],
    ["."],
    [join(dir, "absent")],
    [join(dir, "file")],
    [dir, "--exclude"],
    [dir, "--exclude", "relative"],
    [dir, "--wrong"],
    [dir, "--threads"],
    [dir, "--threads", "0"],
    [dir, "--threads", "65"],
  ]) {
    const result = run(...args);
    assert.ok(result.status > 0);
    assert.equal(result.stdout.length, 0);
  }
});
