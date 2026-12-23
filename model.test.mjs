import test from "node:test";
import assert from "node:assert/strict";
import { mark, summarize, draft, formatBytes, parent } from "./model.ts";
const dir = { name: "test", path: "/test", kind: "dir", bytes: 128, issues: 0 };
const file = { ...dir, path: "/test/deep/a", kind: "file", bytes: 64 };
test("toggle or move a single path, exclude chart data", () => {
  const added = mark([], { ...dir, children: [file] }, "discuss");
  assert.deepEqual(added, [{ ...dir, tag: "discuss" }]);
  const moved = mark(added, dir, "remove");
  assert.deepEqual(moved, [{ ...dir, tag: "remove" }]);
  assert.deepEqual(mark(moved, dir, "remove"), []);
});
test("parent and descendants contribute only once with path boundaries", () => {
  const other = { ...file, path: "/test2/a" };
  assert.deepEqual(summarize([file, other, dir]), { bytes: 192, partial: false });
  assert.deepEqual(summarize([file, { ...dir, bytes: null }]), { bytes: 0, partial: true });
  assert.equal(parent("/test"), "/");
  assert.match(draft([{ ...dir, path: "/a\nb" }]), /\/a\\nb/);
  assert.equal(formatBytes(100 * 1024 ** 3), "100 GiB");
  assert.equal(formatBytes(1024 ** 3), "1 GiB");
});
