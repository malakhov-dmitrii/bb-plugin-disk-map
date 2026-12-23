import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { open, unlink } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Slice } from "./model.ts";

// catalog exits with 2 on a repeated interruption while reading metadata.
export class ScanInterrupted extends Error {
  constructor() {
    super("macOS interrupted reading a folder. Scan again.");
  }
}

function scanError(code: number | null, fallback: string) {
  return code === 2 ? new ScanInterrupted() : new Error(fallback);
}

// A folder is its path relative to the root. The changed names of a folder
// follow it, each with "/" in front. A folder without names is read in full.
export async function batch(
  path: string,
  file: string,
  ignore: string,
  signal: AbortSignal,
  folders: string[],
  onInterrupted?: () => void,
) {
  signal.throwIfAborted();
  const output = await open(file, "wx", 0o600);
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(binary("catalog"), [path, "--exclude", ignore, "--batch"], {
        stdio: ["pipe", output.fd, "ignore"],
        signal,
      });
      child.once("error", reject);
      child.stdin!.on("error", reject);
      child.stdin!.end(folders.join("\0") + "\0");
      child.once("close", resolve);
    });
    // On a partial batch the scanner wrote only complete, independent blocks.
    if (code === 2 && onInterrupted) onInterrupted();
    else if (code !== 0) throw scanError(code, "The catalog update was interrupted");
    return (await output.stat()).size > 0;
  } finally {
    await output.close();
  }
}

export function binary(name: string) {
  return fileURLToPath(new URL((import.meta.url.endsWith("/dist/server.js") ? "../bin/" : "./bin/") + name, import.meta.url));
}
export type Count = { objects: number; folders: number; pending: number; bytes: number; branch: string };
export function scanProgress(line: string, progress: (p: Count) => void) {
  if (!line.startsWith('["progress",')) return;
  const [, objects, folders, pending, bytes, branch] = JSON.parse(line);
  progress({ objects, folders, pending, bytes, branch });
}
export async function collect(
  path: string,
  file: string,
  ignore: string,
  signal: AbortSignal,
  shallow: boolean,
  progress: (p: Count) => void,
) {
  signal.throwIfAborted();
  const output = await open(file, "wx", 0o600);
  try {
    await new Promise<void>((resolve, reject) => {
      signal.throwIfAborted();
      const child = spawn(
        binary("catalog"),
        [path, "--exclude", ignore, "--progress", ...(shallow ? ["--shallow"] : [])],
        { stdio: ["ignore", output.fd, "pipe"], signal },
      );
      child.once("error", reject);
      const reader = createInterface({ input: child.stderr!, crlfDelay: Infinity });
      reader.on("line", (line) => {
        try {
          scanProgress(line, progress);
        } catch {
          child.kill();
        }
      });
      child.once("close", (code) =>
        code === 0 ? resolve() : reject(scanError(code, "The scanner stopped. Check folder access and free disk space.")),
      );
    });
    if (!shallow) await output.sync();
  } catch (e) {
    await unlink(file).catch(() => {});
    throw e;
  } finally {
    await output.close();
  }
}

type Item = [string, 1 | 2 | 3, number, number, Item[]?];
// Current totals, changed folders, the catalogue's own totals, saved FSEvents position.
type Summary = [number, number, number, number, number, number, number, string];
type Result = [number, number, number, Item[], number];
type Read = { path: string; offset?: number; query?: string };
function rows(data: Item[], base: string): Slice[] {
  return data.map(([name, kind, bytes, issues, children]) => {
    const path = join(base, name);
    return {
      path,
      name,
      kind: kind === 1 ? "dir" : kind === 2 ? "file" : "link",
      bytes,
      issues,
      ...(children ? { children: rows(children, path) } : {}),
    };
  });
}
const encode = (v: string) => Buffer.from(v).toString("hex");
export class Tree {
  private proc: ChildProcessWithoutNullStreams;
  private waiting: { resolve: (value: unknown) => void; reject: (e: Error) => void }[] = [];
  private closed = false;
  readonly ready: Promise<Summary>;
  constructor(file: string) {
    this.proc = spawn(binary("tree"), [file], { stdio: "pipe" });
    this.ready = this.response<Summary>();
    this.proc.once("error", () => this.close());
    this.proc.once("close", () => this.close());
    this.proc.stdin.on("error", () => this.close());
    const reader = createInterface({ input: this.proc.stdout, crlfDelay: Infinity });
    reader.on("line", (line) => {
      try {
        const value: unknown = JSON.parse(line);
        this.waiting.shift()?.resolve(value);
      } catch {
        this.close();
      }
    });
  }
  private response<T>(command?: string) {
    return new Promise<T>((resolve, reject) => {
      if (this.closed) {
        reject(new Error("The index is unavailable"));
        return;
      }
      this.waiting.push({ resolve: (value) => resolve(value as T), reject });
      if (command) this.proc.stdin.write(command + "\n");
    });
  }
  async page(relative: string, input: Read) {
    const result = await this.response<Result | null>(
      "Q" + (input.offset ?? 0) + " " + encode(relative) + " " + encode(input.query ?? ""),
    );
    if (!result) return null;
    const [total, issues, indexed, entries, count] = result;
    return { total, issues, indexed, entries: rows(entries, input.path), count };
  }
  // New subfolders to walk, and folders whose update by name needs a full read.
  async apply(relative: string, file: string, deep: boolean) {
    const [missing, reread] = await this.response<[string[], string[]]>(
      (deep ? "D " : "P ") + encode(relative) + " " + encode(file),
    );
    return { missing, reread };
  }
  // Append the changed folders and the FSEvents position they reach to the log.
  async save(position: string) {
    return (await this.response<[boolean, number]>("F " + encode(position) + " "))[0];
  }
  // For an index that a newer one replaces: answer what was already asked, then end.
  retire() {
    if (!this.closed) this.proc.stdin.end();
  }
  // With a position the process first saves its changes, then ends by itself.
  close(position?: string) {
    if (this.closed) return;
    this.closed = true;
    const running = this.proc.exitCode === null && this.proc.signalCode === null;
    if (position !== undefined && running) this.proc.stdin.write("F " + encode(position) + " \n");
    this.proc.stdin.end();
    if (running) {
      if (position === undefined) this.proc.kill();
      else setTimeout(() => this.proc.exitCode === null && this.proc.signalCode === null && this.proc.kill(), 5000).unref();
    }
    for (const req of this.waiting.splice(0)) req.reject(new Error("Could not read the index"));
  }
}
