import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile, rename, stat, mkdir, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Page } from "./model.ts";

export const seed = z.string().max(139000).regex(/^[0-9a-f]{64}(?:\.\d+){2,}$/);
const saved = z.object({
  format: z.literal(2),
  root: z.string().startsWith("/"),
  id: z.string().uuid(),
  identity: z.string(),
  cursor: z.string().regex(/^\d+$/).optional(),
  // Optional DiskBulk checksum, pre-scan cursor, firmlink pairs and directory ordinals.
  seed: seed.optional().catch(undefined),
  updated: z.number(),
  length: z.number(),
  bytes: z.number(),
  objects: z.number(),
  issues: z.number(),
});
export type Saved = z.infer<typeof saved>;

export function covers(root: string, path: string) {
  if (root === path) return true;
  if (root !== "/" && !path.startsWith(root + "/")) return false;
  if (root === "/" || root === "/System" || root === "/System/Volumes/Data") {
    const logical = path.replace(/^\/System\/Volumes\/Data\//, "/");
    if (/^\/(dev|home|Volumes|System\/Volumes)(\/|$)/.test(logical)) return false;
    if (root !== "/System/Volumes/Data" && path.startsWith("/System/Volumes/")) return false;
  }
  return true;
}
export async function identity(path: string) {
  const st = await stat(path, { bigint: true });
  return [st.dev, st.ino, st.birthtimeNs].join(":");
}
const key = (root: string) => createHash("sha256").update(root).digest("hex") + ".json";
const internal = (root: string) => !/^\/(Volumes|Network|net|mnt|System\/Volumes)(\/|$)/i.test(root);

// Files that bin/tree keeps beside a catalogue: its index and its change log.
const derived = [".idx", ".log", ".idx.tmp", ".log.tmp"];

export class Snapshots {
  private lastPreview = "";
  private records = new Map<string, Saved>();
  private extra = 0;
  readonly ready: Promise<void>;
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
    this.ready = this.load();
  }
  private async load() {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    for (const file of await readdir(this.dir)) {
      if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
      try {
        const meta = saved.parse(JSON.parse(await readFile(join(this.dir, file), "utf8")));
        if (key(meta.root) !== file) continue;
        const info = await stat(this.path(meta.id));
        if (info.size === meta.length && info.isFile()) this.records.set(meta.root, meta);
      } catch {
        /* A missing or incomplete generation is never a cache hit. */
      }
    }
    // Nothing writes here yet: a catalogue, index or log without a manifest is a leftover.
    const kept = new Set([...this.records.values()].map((item) => item.id));
    for (const file of await readdir(this.dir)) {
      const id = /^([0-9a-f-]{36})\.dmap(\.(idx|log))?(\.tmp)?$/.exec(file)?.[1];
      if (id && !kept.has(id)) await unlink(join(this.dir, file)).catch(() => {});
    }
  }
  path(id: string) {
    return join(this.dir, id + ".dmap");
  }
  bytes() {
    return [...this.records.values()].reduce((sum, item) => sum + item.length, this.extra);
  }
  // The index and the log also use disk space. Their size changes over time.
  async measure() {
    let sum = 0;
    for (const item of this.records.values())
      for (const suffix of derived) sum += (await stat(this.path(item.id) + suffix).catch(() => null))?.size ?? 0;
    this.extra = sum;
  }
  async remove(id: string) {
    await unlink(this.path(id)).catch(() => {});
    for (const suffix of derived) await unlink(this.path(id) + suffix).catch(() => {});
  }
  // Two small previews let the panel paint before the full mapping is ready.
  async remember(root: string, page: Page) {
    const record = this.records.get(root);
    if (!record || !internal(root)) return;
    const key = record.id + page.path;
    if (key === this.lastPreview) return;
    this.lastPreview = key;
    const file = join(this.dir, page.path === root ? "root.page" : "recent.page");
    const tmp = join(this.dir, randomUUID() + ".tmp");
    const data = JSON.stringify({ id: record.id, page });
    if (data.length > 1500000) return;
    try {
      await writeFile(tmp, data, { flag: "wx", mode: 0o600 });
      await rename(tmp, file);
    } catch {
      await unlink(tmp).catch(() => {});
    }
  }
  async preview(root: string, path: string) {
    const record = this.records.get(root);
    if (!record || !internal(root)) return;
    try {
      const file = join(this.dir, path === root ? "root.page" : "recent.page");
      const result = JSON.parse(await readFile(file, "utf8"));
      if (result.id === record.id && result.page.path === path) return result.page as Page;
    } catch {
      /* No saved page for this path. */
    }
  }
  latest() {
    return [...this.records.values()].filter((r) => internal(r.root)).sort((a, b) => b.updated - a.updated)[0];
  }
  get(path: string) {
    return [...this.records.values()].filter((r) => covers(r.root, path)).sort((a, b) => b.updated - a.updated)[0];
  }
  // Each generation is written separately. Only the atomic manifest rename
  // publishes it; a previous reader may keep its mapping through unlink.
  async publish(meta: Saved) {
    const file = join(this.dir, key(meta.root));
    const tmp = join(this.dir, randomUUID() + ".tmp");
    await writeFile(tmp, JSON.stringify(meta), { flag: "wx", mode: 0o600 });
    await rename(tmp, file);
    const old = this.records.get(meta.root);
    this.records.set(meta.root, meta);
    if (old && old.id !== meta.id) await this.remove(old.id);
    let bytes = 0;
    for (const [i, entry] of [...this.records.values()].sort((a, b) => b.updated - a.updated).entries()) {
      bytes += entry.length;
      if (!i || (i < 10 && bytes < 2 * 1024 ** 3)) continue;
      this.records.delete(entry.root);
      await unlink(join(this.dir, key(entry.root))).catch(() => {});
      await this.remove(entry.id);
    }
  }
}
