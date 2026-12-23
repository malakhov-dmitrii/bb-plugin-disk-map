import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("catalogue read-ahead is optional and only applies to new indexes", (t) => {
  const dir = mkdtempSync("/private/tmp/disk-map-read-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const probe = join(dir, "tree");
  execFileSync("clang++", ["-std=c++20", "-x", "c++", "-", "-o", probe], {
    cwd: fileURLToPath(new URL(".", import.meta.url)),
    input: `
      #include <fcntl.h>
      #include <cerrno>
      #include <cstdio>
      #include <cstdlib>
      int hint(int fd,int op,radvisory *span) {
          if (fd<0 || op!=F_RDADVISE) std::abort();
          std::fprintf(stderr,"%lld %d\\n",span->ra_offset,span->ra_count);
          if(std::getenv("DENY_ADVICE")) { errno=ENOTSUP; return -1; }
          return 0;
      }
      #define fcntl hint
      #include "tree.cpp"
    `,
  });
  // One 10 MiB folder block. No corresponding files need to exist on disk.
  const count = 100000;
  const raw = Buffer.alloc(20 + count * 104, 0);
  raw.writeUInt32LE(raw.length - 4);
  for (let i = 0, p = 20; i < count; i++, p += 104) {
    raw.writeUInt16LE(80, p);
    raw[p + 2] = 2;
    raw.writeUInt32LE(4096, p + 4);
    raw.writeUInt32LE(i + 2, p + 12);
    raw.writeUInt32LE(1, p + 20);
    raw.write(String(i).padStart(80, "a"), p + 24);
  }
  const a = join(dir, "a");
  const b = join(dir, "b");
  writeFileSync(a, raw);
  copyFileSync(a, b);
  function scan(path, denied = false, input = "") {
    const r = spawnSync(probe, [path], {
      env: denied ? { ...process.env, DENY_ADVICE: "1" } : process.env,
      input,
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout.split("\n")[0]).slice(0, 3), [4096 * count, 0, count + 1]);
    return r.stderr;
  }
  const step = 4 << 20;
  assert.equal(scan(a), "0 " + step + "\n" + step + " " + step + "\n" +
    2 * step + " " + (raw.length - 2 * step) + "\n");
  assert.equal(scan(b, true), "0 " + step + "\n");
  assert.deepEqual(readFileSync(a + ".idx"), readFileSync(b + ".idx"));
  assert.equal(scan(a), "");
  assert.equal(scan(a, false, "P  " + Buffer.from(b).toString("hex") + "\n"), "");
  const c = join(dir, "c");
  copyFileSync(a, c);
  symlinkSync("missing", c + ".idx");
  assert.equal(scan(c), "");
  assert.deepEqual(readFileSync(c + ".idx"), readFileSync(a + ".idx"));
});
