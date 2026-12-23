import { readdir, realpath, mkdtemp, rm } from "node:fs/promises";
import { join, normalize, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { PAGE, type Page, type Entry } from "./model.ts";
import { Session } from "./session.ts";
import { Bulk } from "./bulk.ts";
import { Snapshots, covers } from "./snapshot.ts";

type Browse = { path: string; query?: string; offset?: number; refresh?: boolean; full?: boolean };
const clean = (path: string) => normalize(path).replace(/\/+$/, "") || "/";
const empty = (path: string): Page => ({
  path,
  entries: [],
  total: 0,
  count: 0,
  issues: 0,
  state: "scanning",
  message: "",
  updated: Date.now(),
});
async function listing(input: Browse): Promise<Page> {
  const page = empty(input.path);
  const files = await readdir(input.path, { withFileTypes: true });
  const query = input.query?.toLowerCase();
  const start = input.offset ?? 0;
  for (const file of files) {
    if (query && !file.name.toLowerCase().includes(query)) continue;
    const kind: Entry["kind"] = file.isDirectory() ? "dir" : file.isSymbolicLink() ? "link" : "file";
    if (page.count++ >= start && page.entries.length < PAGE)
      page.entries.push({ path: join(input.path, file.name), name: file.name, bytes: null, kind, issues: 0 });
  }
  return page;
}

export class DiskIndex {
  private sessions = new Map<string, Session>();
  private bulk = new Bulk();
  private timers = new Map<string, NodeJS.Timeout>();
  private idleMs: number;
  private snapshots: Promise<Snapshots>;
  private temporary: boolean;
  private disposed = false;
  private preview = new Map<string, Promise<Page>>();
  constructor(storage?: string, idleMs = 60_000) {
    this.idleMs = idleMs;
    this.temporary = !storage;
    this.snapshots = (async () => {
      const dir = storage ? join(storage, "maps-v2") : await mkdtemp(join(tmpdir(), "bb-map-"));
      const store = new Snapshots(dir);
      await store.ready;
      return store;
    })();
    void this.snapshots.catch(() => {});
  }
  async resume() {
    const store = await this.snapshots;
    return (
      [...this.sessions.keys()].reverse().find((p) => !/^\/(Volumes|System\/Volumes|Network|mnt|net)(\/|$)/i.test(p)) ??
      store.latest()?.root
    );
  }
  private active(path: string) {
    return [...this.sessions.values()].reverse().find((item) => covers(item.root, path));
  }
  cacheState() {
    return { ...this.bulk.state(), sessions: this.sessions.size, idleMs: this.idleMs };
  }
  // Only a foreground browse or the visible panel's revision poll renews a
  // session. FSEvents, background saves and diagnostics never renew it.
  private touch(item: Session) {
    const root = item.root;
    const timer = this.timers.get(root);
    if (timer) return void timer.refresh();
    this.timers.set(root, setTimeout(() => this.evict(root, "idle"), this.idleMs).unref());
  }
  private evict(root: string, reason: string) {
    clearTimeout(this.timers.get(root));
    this.timers.delete(root);
    this.sessions.get(root)?.close();
    this.sessions.delete(root);
    if (reason !== "refresh") this.bulk.close(reason, root);
    this.preview.clear();
  }
  revision(path: string) {
    const item = this.active(clean(path));
    if (item) {
      this.touch(item);
      void item.capacity();
    }
    return item?.version ?? "";
  }
  private session(path: string, store: Snapshots, refresh: boolean, full: boolean) {
    const active = this.active(path);
    const saved = store.get(path);
    if (active && !refresh) return active;
    if (!full && active?.tree && active.root !== path && !active.stopped && !active.error) {
      active.refresh(path);
      return active;
    }
    const root = active?.root ?? saved?.root ?? path;
    const prior = store.get(root);
    this.evict(root, "refresh");
    for (const key of this.sessions.keys()) if (covers(root, key)) this.evict(key, "replaced");
    const item = new Session(root, store, prior?.root === root ? prior : undefined, refresh, this.bulk, full);
    this.sessions.set(root, item);
    // Limit mapped readers and live FSEvent streams, not the number of
    // visited subdirectories. An evicted root reopens its saved generation.
    if (this.sessions.size > 3) {
      const first = this.sessions.values().next().value;
      if (first) this.evict(first.root, "replaced");
    }
    return item;
  }
  async browse(input: Browse): Promise<Page> {
    const path = clean(input.path);
    const req = { ...input, path };
    const error = (message: string): Page => ({ ...empty(path), state: "error", message });
    if (process.platform !== "darwin") return error("Disk Map works only when the BB server runs on a Mac.");
    try {
      const store = await this.snapshots;
      if (this.disposed) return error("The map is closed.");
      if (!path.startsWith("/") || path.includes("\0") || /^\/(dev|home)(\/|$)/.test(path) || covers(store.dir, path))
        return error("This is a system folder. It is not scanned.");
      if (path === "/Volumes" || path === "/System/Volumes") {
        return { ...(await listing(req)), state: "done", message: "Choose a volume to scan." };
      }
      if (!this.active(path) && !store.get(path)) {
        if ((await realpath(path)).normalize("NFC") !== path.normalize("NFC"))
          return error("Enter a path without symbolic links.");
      }
      if (this.disposed) return error("The map is closed.");
      const item = this.session(path, store, !!input.refresh || !!input.full, !!input.full);
      this.touch(item);
      if (!item.tree && !item.stopped && !item.error) await Promise.race([item.initial, delay(35)]);
      const version = item.version;
      let result = item.tree ? await item.tree.page(relative(item.root, path), req) : null;
      if (!result && item.tree && !item.progress && !item.stopped) {
        await item.discover(path);
        result = await item.tree.page(relative(item.root, path), req);
      }
      const scanning = !!item.progress || (!item.tree && !item.error && !item.stopped);
      let page: Page = empty(path);
      if (result) page = { ...page, ...result };
      else if (scanning) {
        const key = JSON.stringify([item.root, path, input.offset, input.query]);
        if (!this.preview.has(key)) {
          if (this.preview.size >= 6) this.preview.clear();
          const cached =
            !req.query && !req.offset && item.progress?.phase === "restore"
              ? store.preview(item.root, path)
              : Promise.resolve(undefined);
          this.preview.set(
            key,
            cached.then((value) => value ?? listing(req)),
          );
        }
        page = await this.preview.get(key)!;
        if (path === item.root) page.total = item.progress?.bytes ?? 0;
      } else if (!item.error && !item.stopped) return error("The folder is unavailable or was moved. Refresh the map.");
      if (!scanning) this.preview.clear();
      if (result && !scanning && !item.stale && !req.query && !req.offset) await store.remember(item.root, page);
      return {
        ...page,
        updated: item.updated,
        version,
        message: item.message,
        stale: item.stale || item.progress?.phase === "restore",
        monitoring: item.monitoring,
        ...(item.volume ? { volume: item.volume } : {}),
        ...(item.progress ? { progress: item.progress } : {}),
        state: item.stopped ? "stopped" : scanning ? "scanning" : item.error && !item.tree ? "error" : "done",
      };
    } catch {
      return error("Could not open the folder or read the index. Check access and refresh the map.");
    }
  }
  stop(path: string) {
    const active = this.active(clean(path));
    active?.stop();
    if (active) this.bulk.close("stopped", active.root);
  }
  dispose() {
    this.disposed = true;
    for (const key of this.sessions.keys()) this.evict(key, "disposed");
    this.bulk.close("disposed");
    this.preview.clear();
    if (this.temporary) void this.snapshots.then((s) => rm(s.dir, { recursive: true, force: true })).catch(() => {});
  }
}
