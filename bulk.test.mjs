import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import {
  mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, linkSync,
  renameSync, readdirSync, symlinkSync, lstatSync, closeSync, openSync, writeSync, fsyncSync,
} from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { DiskIndex } from "./indexer.ts";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

function fixture(t) {
  const dir = mkdtempSync("/private/tmp/disk-bulk-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "data"), cache = join(dir, "maps");
  mkdirSync(cache, { mode: 0o700 });
  mkdirSync(root + "/folder/child", { recursive: true });
  mkdirSync(root + "/empty");
  writeFileSync(root + "/folder/both", Buffer.alloc(4096));
  linkSync(root + "/folder/both", root + "/alias");
  symlinkSync("missing", root + "/broken");
  writeFileSync(root + "/folder/child/файл", Buffer.alloc(8192));
  return { dir, root, cache };
}

function blocks(data) {
  const items = [];
  for (let i = 0; i < data.length;) {
    const n = data.readUInt32LE(i) + 4;
    assert.ok(n >= 20 && i + n <= data.length);
    items.push(data.subarray(i, i + n).toString("hex"));
    i += n;
  }
  return items.sort();
}

async function connect(t, root, cache, horizon = 900) {
  const child = spawn("./bin/provider", [root, cache, "caller", String(horizon)], { stdio: "pipe" });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const closed = once(child, "close");
  child.stderr.resume();
  t.after(() => { if (child.exitCode == null && child.signalCode == null) child.kill(); });
  const first = await lines.next();
  if (first.done) {
    const [code] = await closed;
    if (code === 75 && !process.env.DISK_MAP_REQUIRE_EVENTS) {
      t.skip("Memory pressure or sandbox prevents an in-memory source");
      return;
    }
    assert.fail("provider failed before ready, exit " + code);
  }
  assert.equal(JSON.parse(first.value).ready, true);
  async function command(request) {
    child.stdin.write(request + "\n");
    const next = await lines.next();
    assert.equal(next.done, false);
    return JSON.parse(next.value);
  }
  return {
    command,
    async stop() {
      child.stdin.end();
      assert.equal((await closed)[0], 0);
    },
    async capture(previous, mode = "auto") {
      const id = randomUUID();
      const data = await command(mode + " " + id + (previous ? " " + previous.id + " " + previous.seed : ""));
      assert.equal(data.error, undefined);
      assert.equal(data.v, 1);
      const path = join(cache, id + ".dmap");
      assert.equal(lstatSync(path).mode & 0o777, 0o600);
      assert.equal(lstatSync(path).size, data.source_bytes);
      const stock = execFileSync("./bin/catalog", [root, "--exclude", cache, "--threads", "1"]);
      assert.deepEqual(blocks(readFileSync(path)), blocks(stock));
      assert.ok(data.peak_rss_bytes > 0 && data.peak_rss_bytes < 700 * 1024 ** 2);
      return { ...data, id, path };
    },
  };
}

test("DiskBulk replays changes, preserves links, reopens the source and rejects corrupt hints", {timeout: 30000}, async (t) => {
  const { root, cache } = fixture(t);
  let service = await connect(t, root, cache);
  if (!service) return;
  const first = await service.capture();
  if (!first.watching && !process.env.DISK_MAP_REQUIRE_EVENTS) { t.skip("FSEvents unavailable"); return; }
  assert.equal(first.watching, true);
  assert.equal(first.source, "walk");
  assert.ok(first.seed.length > 65);
  assert.equal((await service.command("auto ../test")).error, "bad_token");
  assert.equal((await service.command("auto " + first.id)).error, "destination");
  const fd = openSync(root + "/alias", "r+");
  try {
    writeSync(fd, Buffer.alloc(16384), 0, 16384, 4096);
    fsyncSync(fd);
    const updated = await service.capture();
    assert.equal(updated.source, "events");
    await service.stop();
    renameSync(root + "/folder/child", root + "/moved");
    mkdirSync(root + "/folder/child");
    writeFileSync(root + "/folder/child/new", Buffer.alloc(32768));
    service = await connect(t, root, cache);
    const restored = await service.capture(updated);
    assert.equal(restored.source, "events");
    assert.equal(restored.restored, true);
    assert.equal((await service.capture(undefined, "walk")).source, "walk");
    await service.stop();
    service = await connect(t, root, cache);
    const bad = await service.capture({ ...restored, seed: restored.seed + ".0" });
    assert.equal(bad.source, "walk");
    assert.equal(bad.reason, "corrupt_seed");
    await service.stop();
    service = await connect(t, root, cache);
    const corrupt = readFileSync(first.path);
    corrupt[12] ^= 1;
    writeFileSync(first.path, corrupt);
    const rejected = await service.capture(first);
    assert.equal(rejected.source, "walk");
    assert.equal(rejected.reason, "corrupt_seed");
    await service.stop();
    assert.equal(readdirSync(cache).some(name => name.startsWith(".barrier-")), false);
  } finally {
    closeSync(fd);
  }
});

async function read(index, path, options = {}) {
  for (let i = 0; i < 500; ++i) {
    const page = await index.browse({ path, ...(i === 0 ? options : {}) });
    if (page.state === "error") assert.fail(page.message);
    if (page.state === "done" && !page.stale) return page;
    await wait(20);
  }
  assert.fail("no current map");
}

test("a visible map keeps one source, then releases both readers and replays changes from disk", {timeout: 40000}, async (t) => {
  const { cache, root } = fixture(t);
  const index = new DiskIndex(cache, 800);
  try {
    const first = await read(index, root);
    if (!index.cacheState().retained && !process.env.DISK_MAP_REQUIRE_EVENTS) {
      t.skip("FSEvents or memory pressure monitoring unavailable");
      return;
    }
    assert.equal(index.cacheState().source, "walk");
    assert.equal(index.cacheState().retained, true);
    for (let i = 0; i < 3; i++) {
      await wait(350);
      assert.ok(index.revision(root + "/folder"));
    }
    assert.equal(index.cacheState().retained, true);
    writeFileSync(root + "/added", Buffer.alloc(8192));
    const next = await read(index, root, { refresh: true });
    assert.equal(index.cacheState().source, "events");
    assert.equal(next.indexed, first.indexed + 1);
    assert.equal(next.total, first.total + 8192);
    const manifests = () => readdirSync(join(cache, "maps-v2")).filter(name => name.endsWith(".dmap"));
    const stored = manifests();
    assert.equal(stored.length, 1);
    for (let i = 0; i < 30 && index.cacheState().retained; i++) await wait(75);
    assert.deepEqual([index.cacheState().retained, index.cacheState().release, index.cacheState().sessions],
      [false, "idle", 0]);
    writeFileSync(root + "/while-away", Buffer.alloc(4096));
    const restored = await read(index, root);
    assert.equal(restored.indexed, next.indexed + 1);
    assert.deepEqual(manifests(), stored);
    assert.equal(index.cacheState().retained, false);
    const renewed = await read(index, root, { refresh: true });
    assert.equal(renewed.total, restored.total);
    assert.equal(renewed.indexed, restored.indexed);
    assert.equal(index.cacheState().source, "disk");
    assert.notDeepEqual(manifests(), stored);
    assert.equal((await read(index, root, { full: true })).total, restored.total);
    assert.equal(index.cacheState().source, "walk");
    assert.equal(index.cacheState().reason, "requested");
    index.stop(root);
    assert.equal(index.cacheState().retained, false);
    assert.equal(index.cacheState().release, "stopped");
  } finally {
    index.dispose();
  }
});

function substitute(t, f) {
  const spawnOriginal = childProcess.spawn;
  const mock = t.mock.method(childProcess, "spawn", (file, args, opts) =>
    file.endsWith("/provider") ? f(spawnOriginal, file, args, opts) : spawnOriginal(file, args, opts));
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}

test("pressure and memory cap during a write discard only the draft, without publishing it", { timeout: 20000 }, async (t) => {
  const { cache, root } = fixture(t);
  let code = 75;
  substitute(t, (run, _, args, opts) => run(process.execPath, ["-e",
    "const fs=require('fs');process.stdout.write('{\"v\":1,\"ready\":true}\\n');" +
    "process.stdin.once('data', b=>{const key=b.toString().trim().split(' ')[1];" +
    "fs.writeFileSync(process.argv[1]+'/'+key+'.dmap', 'incomplete', {flag:'wx',mode:0o600});" +
    "process.exit(Number(process.argv[2]))})", args[1], String(code)], opts));
  const index = new DiskIndex(cache);
  try {
    const a = await read(index, root);
    if (!a.monitoring && !process.env.DISK_MAP_REQUIRE_EVENTS) { t.skip("FSEvents unavailable"); return; }
    assert.equal(index.cacheState().release, "pressure");
    assert.equal(index.cacheState().source, "standard");
    assert.equal(index.cacheState().retained, false);
    assert.equal(a.indexed, 8);
    code = 76;
    writeFileSync(root + "/new", Buffer.alloc(4096));
    const b = await read(index, root, { refresh: true });
    assert.equal(index.cacheState().release, "memory_limit");
    assert.equal(b.total, a.total + 4096);
    assert.equal(b.indexed, a.indexed + 1);
    assert.equal(readdirSync(join(cache, "maps-v2")).filter(n => n.endsWith(".dmap")).length, 1);
  } finally { index.dispose(); }
});

test("stopping an in-flight provider leaves the old generation and its cursor intact", {timeout: 20000}, async (t) => {
  const { cache, root } = fixture(t);
  let hold = false;
  substitute(t, (run, file, args, opts) => hold ?
    run(process.execPath, ["-e", "process.stdin.resume();setInterval(()=>{}, 5000)"], opts) :
    run(file, args, opts));
  const index = new DiskIndex(cache);
  try {
    const first = await read(index, root);
    if (!first.monitoring && !process.env.DISK_MAP_REQUIRE_EVENTS) { t.skip("FSEvents unavailable"); return; }
    const dir = join(cache, "maps-v2");
    const meta = join(dir, readdirSync(dir).find(s => s.endsWith(".json")));
    const old = readFileSync(meta);
    index.stop(root);
    hold = true;
    await index.browse({ path: root, refresh: true });
    for (let i = 0; i < 200 && !index.cacheState().busy; ++i) await wait(10);
    assert.equal(index.cacheState().busy, true);
    index.stop(root);
    await wait(100);
    assert.equal(index.cacheState().retained, false);
    assert.deepEqual(readFileSync(meta), old);
    assert.equal((await index.browse({ path: root })).state, "stopped");
    assert.equal(readdirSync(dir).filter(n => n.endsWith(".dmap")).length, 1);
  } finally { index.dispose(); }
});

test("a different writer changes two files by opposite 4 KiB steps without closing them", {timeout: 20000}, async (t) => {
  const { cache, root } = fixture(t);
  const owner = spawn("/usr/bin/python3", ["-I", "-S", "-B", "-c", [
    "import sys,os,fcntl,struct",
    "root=sys.argv[1]",
    "a=open(root+'/folder/grow','xb',buffering=0)",
    "b=open(root+'/empty/hole','xb',buffering=0)",
    "a.write(b'g'*4096);b.write(b'h'*8192)",
    "os.fsync(a.fileno());os.fsync(b.fileno())",
    "print('open',flush=True);input()",
    "a.write(b'g'*4096)",
    // F_PUNCHHOLE (Darwin). Only the file this process opened exclusively.
    "fcntl.fcntl(b.fileno(),99,struct.pack('=IIqq',0,0,4096,4096))",
    "os.fsync(a.fileno());os.fsync(b.fileno())",
    "print('changed',flush=True);input()",
  ].join("\n"), root]);
  owner.stderr.resume();
  const stopped = once(owner, "close");
  const lines = createInterface({input: owner.stdout})[Symbol.asyncIterator]();
  try {
    assert.equal((await lines.next()).value, "open");
    // A zero horizon models files older than the recency window.
    const service = await connect(t, root, cache, 0);
    if (!service) return;
    const a = await service.capture();
    if (!a.watching && !process.env.DISK_MAP_REQUIRE_EVENTS) { t.skip("FSEvents unavailable"); return; }
    assert.equal(a.recent_files, 0);
    owner.stdin.write("go\n");
    assert.equal((await lines.next()).value, "changed");
    assert.equal(lstatSync(root + "/folder/grow").blocks * 512, 8192);
    assert.equal(lstatSync(root + "/empty/hole").blocks * 512, 4096);
    const b = await service.capture();
    assert.equal(b.source, "events");
    assert.equal(b.recent_checked, 0);
    assert.equal(b.writer_dirs, 2);
    await service.stop();
  } finally {
    owner.stdin.end("close\n");
    await stopped;
  }
});

test("native source refuses high pressure and exits on notification or either memory bound", (t) => {
  const { dir } = fixture(t);
  const executable = join(dir, "budget");
  // No pressure is induced. Only this private translation unit substitutes
  // the sysctl and own-process sample, and records the dispatch callbacks.
  execFileSync("/usr/bin/clang++", ["-std=c++20", "-x", "c++", "-", "-o", executable], {
    input: `
      #include <dispatch/dispatch.h>
      #include <libproc.h>
      #include <sys/resource.h>
      #include <sys/sysctl.h>
      #include <unistd.h>
      #include <atomic>
      #include <cstring>
      #include <cstdlib>
      static dispatch_function_t pressure, sample;
      static int mode;
      static std::atomic<int> large{0};
      static void intercept(dispatch_source_t stream, dispatch_function_t callback) {
        if (!pressure) pressure = callback; else sample = callback;
        dispatch_source_set_event_handler_f(stream, callback);
      }
      static int fakeLevel(const char *name, void *out, size_t *n, void *, size_t) {
        if (strcmp(name, "kern.memorystatus_vm_pressure_level") || *n != sizeof(int) || mode == 3) return -1;
        *static_cast<int*>(out) = mode == 1 ? DISPATCH_MEMORYPRESSURE_WARN :
                                 mode == 2 ? DISPATCH_MEMORYPRESSURE_CRITICAL : DISPATCH_MEMORYPRESSURE_NORMAL;
        return 0;
      }
      static int usage(pid_t pid, int flavor, rusage_info_t *out) {
        if (pid != getpid() || flavor != RUSAGE_INFO_V4) return -1;
        auto &info = *reinterpret_cast<rusage_info_v4 *>(out);
        if (large.load() == 5) info.ri_resident_size = 685ull << 20;
        if (large.load() == 6) info.ri_phys_footprint = 685ull << 20;
        return 0;
      }
      #define dispatch_source_set_event_handler_f intercept
      #define sysctlbyname fakeLevel
      #define proc_pid_rusage usage
      #include "bulk/budget.hpp"
      int main(int argc, char **argv) {
        if (argc != 2) return 3;
        mode = atoi(argv[1]);
        dm::Budget::start();
        if (!pressure || !sample) return 4;
        if (mode == 4) pressure(nullptr);
        if (mode == 5 || mode == 6) { large.store(mode); sample(nullptr); }
        return 0;
      }
    `,
  });
  for (const [mode, expected] of [0, 75, 75, 75, 75, 76, 76].entries()) {
    const child = spawnSync(executable, [String(mode)], { timeout: 10000 });
    assert.equal(child.status, expected, "budget case " + mode);
  }
});

test("a firmlink binds the enumerated id and opened directory without accepting a replacement", (t) => {
  const { dir, root } = fixture(t);
  const exe = join(dir, "check-firmlink");
  execFileSync("/usr/bin/clang++", ["-std=c++20", "-O2", "-pthread", "-framework", "CoreServices",
    "-framework", "CoreFoundation", "-x", "c++", "-", "-o", exe], {
    input: `
      #include "bulk/source.hpp"
      #include <cassert>
      int main(int argc, char **argv) {
        assert(argc == 2);
        Batch parent;
        parent.fd = openDirectory(AT_FDCWD, argv[1]);
        struct stat st{};
        assert(parent.fd >= 0 && !fstatat(parent.fd, "folder", &st, AT_SYMLINK_NOFOLLOW));
        Options opt;
        opt.root = parent.fd; opt.device = st.st_dev; opt.path = argv[1];
        dm::DirectoryReader reader(opt);
        const uint64_t listed = st.st_ino + 50000;
        Child row{6, directory, 0, 0, listed, 1};
        Entry item{};
        item.returned.commonattr = ATTR_CMN_FLAGS;
        recent.begin(0);
        auto reject = [&] {
          try { reader.read("folder", listed); }
          catch (const dm::Retry &e) { assert(!strcmp(e.why, "identity_changed")); return; }
          assert(false);
        };
        recent.add(parent, "folder", row, &item);
        assert(recent.firmlinks.empty());
        reject();
        item.flags = SF_FIRMLINK;
        item.returned.commonattr = 0;
        recent.add(parent, "folder", row, &item);
        assert(recent.firmlinks.empty());
        item.returned.commonattr = ATTR_CMN_FLAGS;
        recent.add(parent, "folder", row, &item);
        assert(recent.firmlinks.size() == 1);
        assert(recent.matches("folder", listed, st));
        assert(!recent.matches("other", listed, st));
        assert(!recent.matches("folder", listed + 1, st));
        auto changed = st;
        changed.st_birthtimespec.tv_sec++;
        assert(!recent.matches("folder", listed, changed));
        assert(!reader.read("folder", listed).empty());
        assert(!renameat(parent.fd, "folder", parent.fd, "previous"));
        assert(!mkdirat(parent.fd, "folder", 0700));
        reject();
      }
    `,
  });
  execFileSync(exe, [root]);
});



