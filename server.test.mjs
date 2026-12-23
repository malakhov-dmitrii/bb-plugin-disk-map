import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, lstatSync, symlinkSync, rmSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { createFakePluginHost, experimental_scanPublicSdkOnly } from "@get-bb/plugin-sdk/testing";
import { fileURLToPath } from "node:url";
import plugin from "./server.ts";

async function sandbox(t) {
  const path = mkdtempSync("/private/tmp/disk-map-rpc-");
  const { bb, harness } = createFakePluginHost({ pluginId: "disk-map" });
  await plugin(bb);
  t.after(async () => {
    await harness.lifecycle.dispose();
    rmSync(path, { recursive: true, force: true });
  });
  const call = (method, input) => harness.behavior.callRpc(method, input);
  const browse = async (input = {}) => {
    const request = { path, ...input };
    let page = await call("browse", request);
    for (let i = 0; i < 100 && page.state === "scanning"; i++) {
      await wait(10);
      page = await call("browse", { ...request, refresh: false });
    }
    return page;
  };
  return { path, browse, call };
}
test("real RPC round trip: strict JSON, nested chart, filtering, invalidation", async (t) => {
  const { path, browse, call } = await sandbox(t);
  mkdirSync(path + "/parent/child", { recursive: true });
  const file = path + "/parent/child/example";
  writeFileSync(file, Buffer.alloc(4100));
  writeFileSync(path + "/other", "");
  const page = await browse();
  assert.equal(page.state, "done");
  assert.equal(page.issues, 0);
  assert.equal(page.count, 2);
  const leaf = page.entries[0].children[0].children[0];
  assert.equal(leaf.path, file);
  assert.equal(leaf.bytes, lstatSync(file).blocks * 512);
  assert.equal(leaf.kind, "file");
  assert.deepEqual(JSON.parse(JSON.stringify(page)), page);
  writeFileSync(path + "/more", "A");
  assert.equal((await browse()).count, 2);
  assert.equal((await browse({ refresh: true })).count, 3);
  assert.equal((await browse({ query: "MO" })).entries[0].name, "more");
  await assert.rejects(call("browse", { path: "../" }));
  await assert.rejects(call("browse", { path, offset: -1 }));
});
test("paging, symlink boundary, absent and empty directories", async (t) => {
  const { path, browse } = await sandbox(t);
  for (let i = 0; i < 240; i++) writeFileSync(path + "/sample" + i, "a");
  const first = await browse();
  const second = await browse({ offset: 200 });
  assert.equal(first.entries.length, 200);
  assert.equal(second.entries.length, 40);
  assert.equal(new Set([...first.entries, ...second.entries].map((e) => e.name)).size, 240);
  mkdirSync(path + "/empty");
  symlinkSync(path, path + "/cycle");
  assert.equal((await browse({ path: path + "/cycle" })).state, "error");
  assert.equal((await browse({ path: path + "/absent" })).state, "error");
  assert.equal((await browse({ path: path + "/empty" })).state, "done");
});
test("public plugin surface", async () => {
  const result = await experimental_scanPublicSdkOnly(fileURLToPath(new URL(".", import.meta.url)), {
    allow: [/^react$/],
  });
  assert.deepEqual(result.violations, []);
  assert.deepEqual(result.privateDependencies, []);
});
