import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("failed read-ahead cannot change the catalogue or skip the rest of a directory", (t) => {
  const dir = mkdtempSync("/private/tmp/disk-map-prefetch-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "root");
  mkdirSync(path);
  for (let i = 0; i < 4100; i++) writeFileSync(join(path, "f" + i), "");
  writeFileSync(join(path, "ignored"), "excluded");
  writeFileSync(join(path, "ж🙂"), "regular");
  linkSync(join(path, "ж🙂"), join(path, "hardlink"));
  symlinkSync("ж🙂", join(path, "symlink"));
  const args = [path, "--exclude", join(path, "ignored"), "--threads", "4", "--progress"];
  const expected = spawnSync(fileURLToPath(new URL("./bin/catalog", import.meta.url)), args);
  assert.equal(expected.status, 0);
  // Simulate a slow, saturated directory without making 65k files. Fail only
  // the advisory stat calls, never the real enumeration or its fallbacks.
  const probe = join(dir, "catalog");
  execFileSync("clang++", ["-std=c++17", "-pthread", "-x", "c++", "-", "-o", probe], {
    cwd: fileURLToPath(new URL(".", import.meta.url)),
    input: `
      #include <sys/stat.h>
      #include <sys/attr.h>
      #include <fcntl.h>
      #include <unistd.h>
      #include <atomic>
      #include <cstring>
      #include <cstdlib>
      static std::atomic<int> hints{0};
      static int hint(int, const char *name, struct stat *, int flags) {
          if (flags != AT_SYMLINK_NOFOLLOW || !std::strcmp(name, "ignored") ||
              !std::strcmp(name, "symlink")) std::abort();
          ++hints;
          errno = EIO;
          return -1;
      }
      #define fstatat hint
      #include "prefetch.hpp"
      #undef fstatat
      static int large(int fd, struct stat *st) {
          if (fstat(fd, st)) return -1;
          st->st_nlink = UINT16_MAX;
          return 0;
      }
      #define fstat large
      #define getattrlistbulk(...) (usleep(8000), getattrlistbulk(__VA_ARGS__))
      #define main scan
      #include "catalog.cpp"
      #undef main
      int main(int argc, char **argv) {
          int status = scan(argc, argv);
          return hints == 4102 ? status : 3;
      }
    `,
  });
  const actual = spawnSync(probe, args);
  assert.equal(actual.status, 0, String(actual.stderr));
  assert.deepEqual(actual.stdout, expected.stdout);
  assert.equal(JSON.parse(actual.stderr)[3], 0);
});
