import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { lstat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { binary, scanProgress, ScanInterrupted, type Count } from "./native.ts";
import { seed, type Saved } from "./snapshot.ts";

const count = z.number().int().nonnegative();
const response = z.object({
  v: z.literal(1),
  source: z.enum(["walk", "events"]),
  reason: z.string().regex(/^[a-z_]+$/),
  restored: z.boolean(),
  watching: z.boolean(),
  source_bytes: count.positive(),
  resident_bytes: count,
  peak_rss_bytes: count,
  reread: count,
  seed: z.union([seed, z.literal("")]),
});
type Report = z.infer<typeof response>;
type Request = {
  root: string;
  dir: string;
  id: string;
  signal: AbortSignal;
  progress: (p: Count) => void;
  previous?: Saved;
  force: boolean;
};
type Pending = {
  resolve: (report: Report) => void;
  reject: (error: Error) => void;
  progress: Request["progress"];
  interrupted: boolean;
};

// One provider per plugin. Its only client is this pipe. An aborted or incomplete
// response must never be confused with the result of the next request.
class Provider {
  private child: ChildProcessWithoutNullStreams;
  private ready = false;
  private closed = false;
  private pending?: Pending;
  readonly root: string;
  readonly dir: string;
  constructor(root: string, dir: string, onClose: (p: Provider, reason: string) => void) {
    this.root = root;
    this.dir = dir;
    const child = (this.child = spawn(binary("provider"), [root, dir, "caller", "900"], { stdio: "pipe" }));
    const fail = () => this.close();
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    child.stderr.on("error", fail);
    child.once("close", (code) => {
      this.closed = true;
      const reason = code === 75 ? "pressure" : code === 76 ? "memory_limit" : "unavailable";
      onClose(this, reason);
      const job = this.pending;
      this.pending = undefined;
      job?.reject(code === 2 || job.interrupted ? new ScanInterrupted() : new Error(reason));
    });
    createInterface({ input: child.stderr }).on("line", (line) => {
      try {
        if (this.pending) scanProgress(line, this.pending.progress);
      } catch { fail(); }
    });
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (this.closed) return;
      try {
        const data = JSON.parse(line);
        if (!this.ready && data?.v === 1 && data.ready === true) {
          this.ready = true;
          return;
        }
        const job = this.pending;
        if (!this.ready || !job || data?.error) {
          if (job && data?.error === "interrupted") job.interrupted = true;
          fail();
          return;
        }
        const report = response.parse(data);
        this.pending = undefined;
        job.resolve(report);
      } catch { fail(); }
    });
  }
  get available() {
    return !this.closed && !this.pending;
  }
  async run({ id, signal, previous, force, progress }: Request) {
    signal.throwIfAborted();
    const stop = () => this.close();
    signal.addEventListener("abort", stop, { once: true });
    try {
      return await new Promise<Report>((resolve, reject) => {
        const restore = !this.ready && !force && previous?.seed ? " " + previous.id + " " + previous.seed : "";
        this.pending = { resolve, reject, progress, interrupted: false };
        this.child.stdin.write((force ? "walk " : "auto ") + id + restore + "\n");
      });
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.child.stdin.end();
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill();
  }
}

export class Bulk {
  private worker?: Provider;
  private release = "";
  private last = { source: "none", reason: "", ms: 0, rss: 0, peak: 0, reread: 0 };
  // Reading diagnostics is deliberately not a keepalive.
  state() {
    return { ...this.last, retained: !!this.worker, busy: !!this.worker && !this.worker.available, release: this.release };
  }
  close(reason: string, root?: string) {
    if (!this.worker || (root && this.worker.root !== root)) return;
    this.release = reason;
    this.worker.close();
    this.worker = undefined;
  }
  async capture(request: Request): Promise<{ seed?: string } | undefined> {
    const { root, dir, id, signal } = request;
    signal.throwIfAborted();
    if (/^\/(Volumes|System\/Volumes|Network|mnt|net)(\/|$)/i.test(root)) return;
    // Never reserve two large mappings. A concurrent, unrelated walk uses catalog.
    if (this.worker && !this.worker.available) return;
    if (this.worker && (this.worker.root !== root || this.worker.dir !== dir)) this.close("replaced");
    const path = join(dir, id + ".dmap");
    const started = Date.now();
    const worker = (this.worker ??= new Provider(root, dir, (source, reason) => {
      if (source === this.worker) {
        this.release = reason;
        this.worker = undefined;
      }
    }));
    try {
      const r = await worker.run(request);
      signal.throwIfAborted();
      const st = await lstat(path);
      if (!st.isFile() || st.size !== r.source_bytes || st.nlink !== 1 ||
          st.uid !== process.getuid?.() || st.mode & 0o077) throw Error("invalid_catalogue");
      this.last = {
        source: r.restored ? "disk" : r.source,
        reason: r.reason,
        ms: Date.now() - started,
        rss: r.resident_bytes,
        peak: r.peak_rss_bytes,
        reread: r.reread,
      };
      if (worker === this.worker) {
        this.release = "";
        if (!r.watching) this.close("offline");
      }
      return r.seed ? { seed: r.seed } : {};
    } catch (error) {
      if (worker === this.worker) this.close("aborted");
      // A killed helper may leave its unpublished, single-use draft. Its
      // close event has fired before run() rejects. Never reuse a partial file.
      if (signal.aborted) signal.throwIfAborted();
      if (error instanceof ScanInterrupted) throw error;
      const st = await lstat(path).catch(() => null);
      if (st) {
        if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid?.() || st.mode & 0o077)
          throw Error("invalid_draft");
        await unlink(path);
      }
      this.last = { source: "standard", reason: this.release || "unavailable", ms: 0, rss: 0, peak: 0, reread: 0 };
      return;
    }
  }
}

