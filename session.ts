import { randomUUID } from "node:crypto";
import { lstat, stat, unlink } from "node:fs/promises";
import { basename, dirname, relative, join } from "node:path";
import { Tree, collect, batch, ScanInterrupted, type Count } from "./native.ts";
import { capacity } from "./volume.ts";
import { Snapshots, identity, type Saved, covers } from "./snapshot.ts";
import { Watch } from "./watch.ts";
import type { Bulk } from "./bulk.ts";
import type { Progress } from "./model.ts";

const zeros = { bytes: 0, folders: 0, pending: 1, objects: 0, branch: "" };
// FSEvents IDs are decimal strings of up to 20 digits.
const later = (a: string, b: string) => (b.length > a.length || (b.length === a.length && b > a) ? b : a);
const requestBytes = 4 * 1024 * 1024;
// A big folder is read by the names of its events. Space can also change
// with no event (a preallocation is released), so read it in full this often.
const wholeEvery = 600000;

export class Session {
  // A burst of changes can overflow the event stream. The system history still
  // holds those events: read it again after these delays, then report a gap.
  static retryAfter = [2000, 10000, 30000];
  static saveDelay = 120000;
  tree?: Tree;
  private building?: Tree;
  progress?: Progress;
  private watch?: Watch;
  private controller = new AbortController();
  private pending = new Set<string>();
  private subtrees = new Set<string>();
  refresh(path: string) {
    this.subtrees.add(path);
    this.pending.add(path);
    this.drain();
  }
  private gap = false;
  readonly root: string;
  private snapshots: Snapshots;
  private running = false;
  private replaying = false;
  private applyingHistory = false;
  private failed = false;
  private closed = false;
  private serial = 0;
  private readonly token = randomUUID();
  private cursor?: string;
  // Newest FSEvents ID delivered, covered by applied updates, and written to the log.
  private seen = "";
  private reached = "";
  private saved = "";
  private saver?: NodeJS.Timeout;
  private retry?: NodeJS.Timeout;
  private drops = 0;
  private readonly started = Date.now();
  private whole = new Map<string, number>();
  monitoring = false;
  stopped = false;
  updated = Date.now();
  message = "";
  readonly initial: Promise<void>;
  volume?: { total: number; free: number };
  private lastVolume = 0;
  constructor(root: string, snapshots: Snapshots, old?: Saved, refresh = false, bulk?: Bulk, full = false) {
    this.root = root;
    this.snapshots = snapshots;
    this.initial = this.start(old, refresh, bulk, full).catch((error: unknown) =>
      this.fail(error instanceof ScanInterrupted ? error.message : "Could not read the folder. Check the path and access."),
    );
  }
  get version() {
    return this.token + "-" + this.serial;
  }
  get stale() {
    return !!this.tree && (!!this.progress || this.replaying || this.applyingHistory || this.gap || this.failed || this.stopped);
  }
  get error() {
    return this.failed;
  }
  private get signal() {
    return this.controller.signal;
  }
  private get inactive() {
    return this.closed || this.signal.aborted;
  }
  private fail(text: string) {
    if (this.inactive) return;
    this.failed = true;
    this.message = text;
    this.progress = undefined;
    this.serial++;
    this.watch?.close();
    this.monitoring = false;
  }
  private interrupted() {
    if (this.inactive) return;
    // Keep watching readable folders. The gap prevents a checkpoint until
    // a complete refresh or a replay from the previous good cursor.
    this.gap = true;
    this.message = "macOS interrupted reading some folders. Refresh the map.";
    this.serial++;
  }
  async capacity(force = false) {
    if (!force && Date.now() - this.lastVolume < 2500) return;
    this.lastVolume = Date.now();
    try {
      await this.snapshots.measure();
      const next = await capacity(this.root, this.snapshots.bytes());
      if (this.volume && Math.abs(this.volume.free - next.free) > 16 * 1024 ** 2) this.serial++;
      this.volume = next;
    } catch {
      /* A disconnected disk has no reliable capacity. */
    }
  }
  private tracking(since?: string, resumed = false) {
    this.replaying = !!since;
    let start = "";
    let release: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.watch = new Watch(this.root, this.snapshots.dir, since, {
      ready: (id) => {
        this.monitoring = true;
        // A resumed stream must not move the position that a new map starts from.
        if (!resumed) this.cursor = since ?? id;
        start = id;
        this.serial++;
        release();
      },
      history: () => {
        this.replaying = false;
        // Delivery can finish while the last batch is still being applied.
        this.applyingHistory = this.running || this.pending.size > 0;
        this.drops = 0;
        // Every change up to the start of this stream was delivered.
        this.seen = later(this.seen, start);
        this.serial++;
        this.drain();
        this.settle();
      },
      subtree: (path) => {
        this.subtrees.add(path);
      },
      batch: (paths, id) => {
        for (const path of paths) this.pending.add(path);
        this.seen = later(this.seen, id);
        this.drain();
      },
      offline: () => {
        this.monitoring = false;
        this.replaying = false;
        this.serial++;
        release();
        this.message = "No live updates · refresh by hand";
        if (since) this.failed = true;
      },
      reset: (dropped) => {
        this.monitoring = false;
        this.replaying = false;
        this.serial++;
        release();
        // Everything up to `seen` was delivered. Later events come from the history.
        const from = this.seen || since || start;
        if (dropped && from && !this.gap && !this.inactive && this.drops < Session.retryAfter.length) {
          this.replaying = true;
          this.retry = setTimeout(() => {
            this.retry = undefined;
            if (!this.inactive && !this.failed) void this.tracking(from, true);
          }, Session.retryAfter[this.drops++]);
          this.retry.unref();
          return;
        }
        this.gap = true;
        this.message = "Some change history is missing. Refresh the map.";
        if (since && !this.inactive) void this.tracking();
      },
    });
    return waiting;
  }
  private async start(old: Saved | undefined, refresh: boolean, bulk: Bulk | undefined, full: boolean) {
    this.running = true;
    void this.capacity();
    const stamp = await identity(this.root);
    if (this.inactive) return;
    if (old && old.identity === stamp) {
      this.progress = {
        ...zeros,
        root: this.root,
        phase: "restore",
        objects: old.objects,
        bytes: old.bytes,
        pending: 0,
      };
      const reader = new Tree(this.snapshots.path(old.id));
      this.building = reader;
      let position = "";
      try {
        const [, , , , bytes, issues, objects, saved] = await reader.ready;
        if (bytes !== old.bytes || issues !== old.issues || objects !== old.objects) throw new Error();
        this.tree = reader;
        this.updated = old.updated;
        position = saved;
      } catch {
        reader.close();
      }
      this.building = undefined;
      if (this.inactive) return;
      if (this.tree && !refresh) {
        this.progress = undefined;
        // The log holds the folders changed up to its position: replay only later events.
        const since = position || old.cursor;
        if (since) {
          this.seen = this.reached = this.saved = position;
          void this.tracking(since);
        } else {
          this.failed = true;
          this.message = "This snapshot has no change history. Refresh by hand.";
        }
        this.running = false;
        this.serial++;
        return;
      }
    }
    await this.tracking();
    if (this.inactive || this.failed) return;
    const id = randomUUID(),
      file = this.snapshots.path(id);
    let published = false;
    const started = Date.now();
    const report = (p: Count) => {
      const progress: Progress = { ...p, phase: "walk", root: this.root };
      if (old && old.identity === stamp) {
        progress.expected = old.objects;
        progress.expectedBytes = old.bytes;
        const elapsed = (Date.now() - started) / 1000;
        if (elapsed > 1 && p.objects > 1000 && p.objects < old.objects)
          progress.seconds = Math.ceil(elapsed * (old.objects / p.objects - 1));
      }
      this.progress = progress;
    };
    try {
      report(zeros);
      const source = this.monitoring ? await bulk?.capture({
        root: this.root, dir: this.snapshots.dir, id, signal: this.signal, progress: report,
        force: full, previous: this.tree && old?.identity === stamp ? old : undefined,
      }) : undefined;
      if (!source) await collect(this.root, file, this.snapshots.dir, this.signal, false, report);
      this.signal.throwIfAborted();
      this.progress = { ...(this.progress ?? zeros), root: this.root, phase: "index", pending: 0 };
      const reader = new Tree(file);
      this.building = reader;
      const [, , , , bytes, issues, objects] = await reader.ready;
      this.signal.throwIfAborted();
      if (stamp !== (await identity(this.root))) throw new Error("changed device");
      const meta: Saved = {
        root: this.root,
        id,
        format: 2,
        bytes,
        objects,
        issues,
        length: (await stat(file)).size,
        identity: stamp,
        updated: Date.now(),
        cursor: this.cursor,
        ...(source?.seed ? { seed: source.seed } : {}),
      };
      this.signal.throwIfAborted();
      await this.snapshots.publish(meta);
      published = true;
      this.signal.throwIfAborted();
      this.updated = meta.updated;
      // A page request can still wait for the old index.
      const previous = this.tree;
      this.tree = reader;
      previous?.retire();
      this.reached = this.saved = "";
      this.building = undefined;
      this.progress = undefined;
      this.serial++;
      this.running = false;
      void this.capacity(true);
      this.drain();
    } catch (error) {
      if (!(error instanceof ScanInterrupted) || !this.tree) throw error;
      this.interrupted();
      this.progress = undefined;
      this.running = false;
      this.drain();
    } finally {
      this.building?.close();
      if (!published) await this.snapshots.remove(id);
    }
  }
  private drain() {
    if (this.running || this.inactive || this.failed || !this.pending.size || !this.tree) return;
    const paths = [...this.pending];
    this.pending.clear();
    if (paths.length === 1 && this.subtrees.has(paths[0]))
      this.progress = { ...zeros, phase: "update", root: paths[0] };
    this.running = true;
    this.serial++;
    const upto = this.seen;
    this.apply(paths, this.tree)
      .then(() => {
        this.reached = later(this.reached, upto);
      })
      .catch(() => this.fail("Some changes were not read. Refresh the map."))
      .finally(() => {
        this.running = false;
        this.progress = undefined;
        this.serial++;
        if (!this.inactive) this.drain();
        this.settle();
      });
  }
  // At rest every delivered event is applied. Save the position some time
  // later, so a folder that changes all the time is written once per interval.
  private settle() {
    if (this.running || this.pending.size) return;
    this.applyingHistory = false;
    if (!this.usable) return;
    this.reached = later(this.reached, this.seen);
    if (this.reached === this.saved || this.saver) return;
    this.saver = setTimeout(() => {
      this.saver = undefined;
      const position = this.reached;
      // An update in progress is saved after it: its end calls settle() again.
      if (!this.tree || !this.usable || this.running || position === this.saved) return;
      this.tree.save(position).then(
        (ok) => {
          if (ok) this.saved = position;
          this.settle();
        },
        () => {},
      );
    }, Session.saveDelay);
    this.saver.unref();
  }
  // A map with lost history must replay from its last good position again.
  // So must a stopped one: its last batch may be cut. A replay in progress is
  // saved once the history is complete.
  private get usable() {
    return !!this.tree && !this.failed && !this.gap && !this.inactive && !this.replaying;
  }
  async discover(path: string) {
    if (!this.tree || this.running || this.inactive || path === this.root) return;
    // Taken before the first await: a batch of events must wait for this read.
    this.running = true;
    try {
      const info = await lstat(path).catch(() => null);
      if (!info?.isDirectory() || info.dev !== (await lstat(this.root)).dev) return;
      await this.apply([path], this.tree);
    } finally {
      this.running = false;
      this.progress = undefined;
      this.serial++;
      this.drain();
      this.settle();
    }
  }
  private async apply(paths: string[], tree: Tree) {
    // Each changed folder with the names that changed in it. The scanner
    // reads a big folder by these names only. No names: read the whole folder.
    const targets = new Map<string, Set<string> | undefined>();
    for (const path of paths) {
      if (!covers(this.root, path)) continue;
      if (path === this.root) {
        targets.set("", undefined);
        continue;
      }
      const dir = relative(this.root, dirname(path));
      if (!targets.has(dir)) targets.set(dir, new Set());
      targets.get(dir)?.add(basename(path));
    }
    const now = Date.now();
    for (const [dir, names] of targets) {
      if (names && now - (this.whole.get(dir) ?? this.started) < wholeEvery) continue;
      targets.set(dir, undefined);
      this.whole.set(dir, now);
    }
    if (this.whole.size > 20000)
      for (const [dir, time] of this.whole) if (now - time >= wholeEvery) this.whole.delete(dir);
    const missing = new Set<string>();
    for (const path of paths)
      if (this.subtrees.delete(path) && path !== this.root && (await lstat(path).catch(() => null))?.isDirectory())
        missing.add(relative(this.root, path));
    const read = async (folders: string[]) => {
      const whole: string[] = [];
      // The scanner takes up to 2048 folders and 8 MiB in one request.
      // A folder with too many changed names is read in full.
      const chunks: string[][] = [];
      let size = Infinity;
      for (let folder of folders) {
        let bytes = Buffer.byteLength(folder) + 1;
        if (bytes > requestBytes) {
          folder = folder.split("\0", 1)[0];
          bytes = Buffer.byteLength(folder) + 1;
        }
        if (size + bytes > requestBytes || chunks[chunks.length - 1].length >= 2048) {
          chunks.push([]);
          size = 0;
        }
        chunks[chunks.length - 1].push(folder);
        size += bytes;
      }
      for (const chunk of chunks) {
        const file = this.snapshots.path(randomUUID());
        try {
          if (await batch(this.root, file, this.snapshots.dir, this.signal, chunk, () => this.interrupted())) {
            const found = await tree.apply("", file, false);
            for (const path of found.missing) missing.add(path);
            whole.push(...found.reread);
          }
        } finally {
          await unlink(file).catch(() => {});
        }
      }
      return whole;
    };
    const dirs = [...targets].sort(([a], [b]) => a.length - b.length);
    const again = await read(
      dirs.map(([dir, names]) => [dir, ...[...(names ?? [])].map((name) => "/" + name)].join("\0")),
    );
    if (again.length) await read(again);
    // Newly added subtrees need one walk. A transient or inaccessible folder
    // stays an explicit omission instead of breaking the live stream.
    for (const path of missing) {
      this.signal.throwIfAborted();
      const dir = join(this.root, path);
      if (!covers(this.root, dir) || covers(this.snapshots.dir, dir)) continue;
      const file = this.snapshots.path(randomUUID());
      try {
        try {
          await collect(dir, file, this.snapshots.dir, this.signal, false, (p) => {
            if (p.objects > 5000) this.progress = { ...p, phase: "update", root: dir };
          });
        } catch (error) {
          this.signal.throwIfAborted();
          if (error instanceof ScanInterrupted) this.interrupted();
          continue;
        }
        this.signal.throwIfAborted();
        await tree.apply(path, file, true);
      } finally {
        await unlink(file).catch(() => {});
      }
    }
    this.updated = Date.now();
    void this.capacity();
  }
  stop() {
    this.stopped = true;
    this.serial++;
    this.controller.abort();
    clearTimeout(this.saver);
    clearTimeout(this.retry);
    this.saver = this.retry = undefined;
    this.building?.close();
    this.watch?.close();
    this.monitoring = false;
    this.progress = undefined;
  }
  close() {
    const position = this.usable && !this.running && this.reached !== this.saved ? this.reached : undefined;
    this.closed = true;
    this.stop();
    this.tree?.close(position);
  }
}
