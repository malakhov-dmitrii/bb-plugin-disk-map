import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  linkSync,
  writeFileSync,
  rmSync,
  statSync,
  unlinkSync,
  appendFileSync,
  existsSync,
  chmodSync,
  copyFileSync,
} from "node:fs";
import { Tree, collect, batch } from "./native.ts";
import { serviceBytes } from "./volume.ts";

test("changing a subtree updates ancestors without a full scan and preserves global hardlink totals", async (t) => {
  const dir = mkdtempSync("/private/tmp/disk-refresh-");
  const root = join(dir, "root"),
    store = join(dir, "store");
  const signal = new AbortController().signal;
  mkdirSync(store);
  mkdirSync(root + "/B", { recursive: true });
  mkdirSync(root + "/A");
  writeFileSync(root + "/B/data", Buffer.alloc(5421));
  const bytes = statSync(root + "/B/data").blocks * 512;
  const full = store + "/index";
  await collect(root, full, store, signal, false, () => {});
  const tree = new Tree(full);
  t.after(() => {
    tree.close();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.equal((await tree.ready)[0], bytes);
  let n = 0;
  async function update(dirs) {
    const file = join(store, String(++n));
    assert.ok(await batch(root, file, store, signal, dirs));
    return (await tree.apply("", file, false)).missing;
  }
  const size = async (path) => (await tree.page(path, { path: root + "/" + path }))?.total;
  linkSync(root + "/B/data", root + "/A/copy");
  await update(["A"]);
  assert.equal(await size("A"), bytes);
  assert.equal(await size("B"), 0);
  assert.equal(await size(""), bytes);
  unlinkSync(root + "/A/copy");
  await update(["A"]);
  assert.equal(await size("B"), bytes);
  writeFileSync(root + "/A/note", "X");
  await update(["missing", "A"]);
  const total = bytes + statSync(root + "/A/note").blocks * 512;
  assert.equal(await size(""), total);
  renameSync(root + "/B", root + "/C");
  assert.deepEqual(await update([""]), ["C"]);
  await collect(root + "/C", store + "/c", store, signal, false, () => {});
  await tree.apply("C", store + "/c", true);
  assert.equal(await size("B"), undefined);
  assert.equal(await size("C"), bytes);
  assert.equal(await size(""), total);
  // An index that a new pass replaces still answers what was already asked.
  const asked = size("C");
  tree.retire();
  assert.equal(await asked, bytes);
  await new Promise((resolve) => setTimeout(resolve, 200));
  await assert.rejects(size(""));
});
test("a reopened index keeps saved changes and their position, and survives a torn log or a damaged index", async (t) => {
  const dir = mkdtempSync("/private/tmp/disk-reopen-");
  const root = join(dir, "root"),
    store = join(dir, "store");
  const signal = new AbortController().signal;
  mkdirSync(store);
  mkdirSync(root + "/keep/deep", { recursive: true });
  mkdirSync(root + "/gone");
  writeFileSync(root + "/keep/deep/data", Buffer.alloc(9000));
  writeFileSync(root + "/gone/old", Buffer.alloc(70000));
  const full = store + "/index";
  await collect(root, full, store, signal, false, () => {});
  let tree = new Tree(full);
  t.after(() => {
    tree.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const first = await tree.ready;
  assert.deepEqual(first.slice(0, 3), first.slice(4, 7));
  assert.equal(first[7], "");
  assert.ok(existsSync(full + ".idx"));
  const read = async (path) => (await tree.page(path, { path: root + "/" + path }))?.total;
  const reopen = async () => {
    tree.close();
    tree = new Tree(full);
    return tree.ready;
  };
  // Opening from the saved index answers like the first pass over the catalogue.
  const before = [await read(""), await read("keep"), await read("gone")];
  assert.deepEqual((await reopen()).slice(0, 3), first.slice(0, 3));
  assert.deepEqual([await read(""), await read("keep"), await read("gone")], before);

  rmSync(root + "/gone", { recursive: true });
  mkdirSync(root + "/keep/deep/new");
  writeFileSync(root + "/keep/deep/new/file", Buffer.alloc(30000));
  linkSync(root + "/keep/deep/data", root + "/keep/alias");
  const patch = store + "/patch";
  assert.ok(await batch(root, patch, store, signal, ["", "keep", "keep/deep"]));
  assert.deepEqual(await tree.apply("", patch, false), { missing: ["keep/deep/new"], reread: [] });
  await collect(root + "/keep/deep/new", store + "/new", store, signal, false, () => {});
  await tree.apply("keep/deep/new", store + "/new", true);
  const changed = [await read(""), await read("keep"), await read("keep/deep"), await read("keep/deep/new")];
  assert.equal(await read("gone"), undefined);
  assert.equal(changed[0], statSync(root + "/keep/deep/data").blocks * 512 + statSync(root + "/keep/deep/new/file").blocks * 512);
  assert.equal(changed[2], changed[3]);

  // Not saved yet: a restart shows the catalogue again.
  assert.deepEqual(await reopen(), first);
  assert.deepEqual(await tree.apply("", patch, false), { missing: ["keep/deep/new"], reread: [] });
  // Saved before the new subfolder was walked: the same events after a restart still ask for the walk.
  assert.equal(await tree.save("41"), true);
  await reopen();
  assert.deepEqual(await tree.apply("", patch, false), { missing: ["keep/deep/new"], reread: [] });
  await tree.apply("keep/deep/new", store + "/new", true);
  assert.equal(await tree.save("42"), true);
  const saved = await reopen();
  assert.equal(saved[7], "42");
  assert.deepEqual(saved.slice(4, 7), first.slice(4, 7));
  assert.equal(saved[0], changed[0]);
  assert.deepEqual([await read(""), await read("keep"), await read("keep/deep"), await read("keep/deep/new")], changed);
  assert.equal(await read("gone"), undefined);

  // A closing process saves first. A torn tail after that is dropped.
  tree.close("43");
  await new Promise((resolve) => setTimeout(resolve, 300));
  const length = statSync(full + ".log").size;
  appendFileSync(full + ".log", Buffer.alloc(37, 7));
  tree = new Tree(full);
  assert.equal((await tree.ready)[7], "43");
  assert.equal(statSync(full + ".log").size, length);
  assert.equal(await read(""), changed[0]);

  // A damaged index is rebuilt from the catalogue. The log still applies.
  tree.close();
  writeFileSync(full + ".idx", "broken");
  tree = new Tree(full);
  const rebuilt = await tree.ready;
  assert.equal(rebuilt[7], "43");
  assert.deepEqual(rebuilt.slice(4, 7), first.slice(4, 7));
  assert.equal(await read(""), changed[0]);
  assert.equal(await read("keep/deep/new"), changed[3]);
});
test("a big folder updated by name answers like the same folder read in full, also after a restart", async (t) => {
  const dir = mkdtempSync("/private/tmp/disk-names-");
  const root = join(dir, "root"),
    store = join(dir, "store");
  const signal = new AbortController().signal;
  mkdirSync(store);
  for (const sub of ["big/keep", "big/old/deep", "big/swap", "other", "closed"]) mkdirSync(join(root, sub), { recursive: true });
  for (let i = 0; i < 4200; i++) writeFileSync(join(root, "big", "f" + i), i % 50 || i >= 300 ? "" : Buffer.alloc(5000 + i));
  for (let i = 0; i < 4200; i++) writeFileSync(join(root, "closed", "f" + i), "");
  const files = { data: 70000, grow: 10, gone: 20000, "keep/a": 9000, "old/deep/b": 30000, "swap/c": 40000 };
  for (const [name, size] of Object.entries(files)) writeFileSync(join(root, "big", name), Buffer.alloc(size));
  // A folder that cannot be read during the scan has no rows to update by name.
  chmodSync(join(root, "closed"), 0);
  await collect(root, store + "/whole", store, signal, false, () => {});
  chmodSync(join(root, "closed"), 0o755);
  copyFileSync(store + "/whole", store + "/named");
  let whole = new Tree(store + "/whole"),
    named = new Tree(store + "/named");
  t.after(() => {
    whole.close();
    named.close();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.deepEqual(await named.ready, await whole.ready);

  unlinkSync(root + "/big/gone");
  rmSync(root + "/big/old", { recursive: true });
  rmSync(root + "/big/swap", { recursive: true });
  writeFileSync(root + "/big/swap", Buffer.alloc(50000));
  appendFileSync(root + "/big/grow", Buffer.alloc(60000));
  writeFileSync(root + "/big/new", Buffer.alloc(11000));
  mkdirSync(root + "/big/fresh");
  writeFileSync(root + "/big/fresh/d", Buffer.alloc(12000));
  renameSync(root + "/big/f7", root + "/big/renamed");
  // big/data keeps its old row in the update by name: one link. The index must still count the file once.
  linkSync(root + "/big/data", root + "/other/alias");
  writeFileSync(root + "/closed/f1", Buffer.alloc(7000));
  const changed = ["gone", "old", "swap", "grow", "new", "f7", "renamed", "never"];
  let n = 0;
  async function update(tree, folders) {
    const file = join(store, "update" + ++n);
    assert.ok(await batch(root, file, store, signal, folders));
    const found = await tree.apply("", file, false);
    for (const path of found.missing) {
      const sub = join(store, "sub" + ++n);
      await collect(join(root, path), sub, store, signal, false, () => {});
      await tree.apply(path, sub, true);
    }
    return found;
  }
  assert.deepEqual(await update(whole, ["big", "other", "closed"]), { missing: ["big/fresh"], reread: [] });
  const byName = await update(named, [
    ["big", ...changed.map((name) => "/" + name)].join("\0"),
    "other\0/alias",
    "closed\0/f1",
  ]);
  assert.deepEqual(byName, { missing: [], reread: ["closed"] });
  assert.deepEqual(await update(named, byName.reread), { missing: [], reread: [] });
  // Only the named rows were read: the new subfolder is not known yet. Its name asks for the full read.
  assert.equal(await named.page("big/fresh", { path: root + "/big/fresh" }), null);
  assert.deepEqual(await update(named, ["big\0/fresh"]), { missing: ["big/fresh"], reread: [] });

  const paths = ["", "big", "big/keep", "big/fresh", "big/old", "big/old/deep", "big/swap", "other", "closed"];
  const answers = async (tree) => {
    const out = [];
    for (const path of paths)
      for (const input of [{ path: root + "/" + path }, { path: root + "/" + path, offset: 200 }, { path: root + "/" + path, query: "e" }])
        out.push(await tree.page(path, input));
    return out;
  };
  const expected = await answers(whole);
  assert.deepEqual(await answers(named), expected);
  const size = (name) => statSync(join(root, name)).blocks * 512;
  const counted = ["data", "grow", "new", "swap", "keep/a", "fresh/d", "f0", "f50", "f100", "f150", "f200", "f250"];
  assert.equal(
    expected[3].total,
    counted.reduce((sum, name) => sum + size("big/" + name), 0),
  );
  assert.equal(expected[paths.indexOf("other") * 3].total, 0);
  assert.equal(expected[paths.indexOf("big/old") * 3], null);

  // The other name of big/data was found by a search. The log keeps the result.
  assert.equal(await named.save("7"), true);
  named.close();
  named = new Tree(store + "/named");
  assert.equal((await named.ready)[7], "7");
  assert.deepEqual(await answers(named), expected);
  // Removing the link by name makes the first name an ordinary file again.
  unlinkSync(root + "/other/alias");
  assert.deepEqual(await update(whole, ["big", "other"]), { missing: [], reread: [] });
  assert.deepEqual(await update(named, ["big\0/data", "other\0/alias"]), { missing: [], reread: [] });
  assert.deepEqual(await answers(named), await answers(whole));

  // A folder replaced by another one with the same name is walked again: its files changed without events.
  renameSync(root + "/big/keep", root + "/away");
  mkdirSync(root + "/big/keep");
  writeFileSync(root + "/big/keep/z", Buffer.alloc(33000));
  for (const tree of [whole, named]) assert.deepEqual((await update(tree, ["", "big\0/keep"])).missing.sort(), ["away", "big/keep"]);
  assert.deepEqual(await answers(named), await answers(whole));
  assert.equal((await named.page("big/keep", { path: root + "/big/keep" })).total, size("big/keep/z"));
  assert.equal((await named.page("away", { path: root + "/away" })).total, size("away/a"));

  // Two names of one file in the big folder: a write through the second name reads the whole folder.
  linkSync(root + "/big/f50", root + "/big/z50");
  for (const tree of [whole, named]) await update(tree, ["big"]);
  appendFileSync(root + "/big/z50", Buffer.alloc(80000));
  assert.deepEqual(await update(whole, ["big"]), { missing: [], reread: [] });
  assert.deepEqual(await update(named, ["big\0/z50"]), { missing: [], reread: ["big"] });
  assert.deepEqual(await update(named, ["big"]), { missing: [], reread: [] });
  assert.deepEqual(await answers(named), await answers(whole));
  // A file whose other name is in another folder is still read by name.
  appendFileSync(root + "/big/grow", Buffer.alloc(4096));
  linkSync(root + "/big/grow", root + "/other/grow");
  for (const tree of [whole, named]) assert.deepEqual(await update(tree, ["other"]), { missing: [], reread: [] });
  assert.deepEqual(await update(whole, ["big"]), { missing: [], reread: [] });
  assert.deepEqual(await update(named, ["big\0/grow"]), { missing: [], reread: [] });
  assert.deepEqual(await answers(named), await answers(whole));

  // An event can name a removed file in another spelling than the stored one. Only a full read finds the row.
  renameSync(root + "/big/data", root + "/moved");
  for (const name of ["DATA", "Ёлка"]) assert.deepEqual(await update(named, ["big\0/" + name]), { missing: [], reread: ["big"] });
  assert.deepEqual(await update(named, ["big"]), { missing: [], reread: [] });
  assert.deepEqual(await update(whole, ["big"]), { missing: [], reread: [] });
  assert.deepEqual(await answers(named), await answers(whole));
  // A short-lived file that the map never had needs no full read.
  assert.deepEqual(await update(named, ["big\0/tmp-1"]), { missing: [], reread: [] });
});
test("APFS reconciliation excludes duplicate mounts and unrelated volumes", () => {
  assert.equal(
    serviceBytes(
      "/dev/disk1 100 6 9 88% /System/Volumes/VM\n/dev/disk1 100 6 9 88% /System/Volumes/Preboot\n/dev/disk2 100 8 9 88% /System/Volumes/Update\n/dev/disk3 100 50 9 88% /Volumes/other",
    ),
    14 * 1024,
  );
});
