import childProcess from "node:child_process";
import { normalize } from "node:path";
import { createInterface } from "node:readline";
import { binary } from "./native.ts";

const data = "/System/Volumes/Data";
const clean = (path: string) => normalize(path).replace(/\/+$/, "") || "/";
const inside = (path: string, dir: string) => dir === "/" || path === dir || path.startsWith(dir + "/");
const logical = (path: string) => (path.startsWith(data + "/") ? path.slice(data.length) : path);
const skipped = ["/home", "/dev", "/Volumes", "/System/Volumes"];

// Compare Unicode-equivalent roots and cache prefixes without rewriting file
// names. The catalogue stores the spelling returned by the directory itself.
function pathsFor(root: string, ignore: string) {
  const prefix = clean(root);
  const key = prefix.normalize("NFC");
  const exclude = ignore && logical(clean(ignore)).normalize("NFC");
  const physical = inside(prefix, data);
  const depth = prefix.split("/").length;
  return (raw: string) => {
    let path = clean(raw);
    if (!physical) path = logical(path);
    const normalized = path.normalize("NFC");
    if (!inside(normalized, key)) return;
    if (exclude && inside(logical(normalized), exclude)) return;
    if (
      (prefix === "/" || prefix === "/System" || prefix === data) &&
      skipped.some((dir) => inside(logical(normalized), dir))
    )
      return;
    if (inside(path, prefix)) return path;
    const rest = path.split("/").slice(depth);
    return rest.length ? prefix + "/" + rest.join("/") : prefix;
  };
}

type Callbacks = {
  ready: (id: string) => void;
  batch: (paths: string[], id: string) => void;
  subtree?: (path: string) => void;
  history: () => void;
  // dropped: only this stream lost events. The system history still has them.
  reset: (dropped: boolean) => void;
  offline: () => void;
};

// Recursive fs.watch cannot replay a saved cursor or report dropped macOS
// events. A failed stream must therefore surface as offline, not as fresh.
export class Watch {
  private readonly stop: () => void;

  constructor(root: string, ignore: string, since: string | undefined, callbacks: Callbacks) {
    const select = pathsFor(root, ignore);
    const child = childProcess.spawn(binary("events"), since === undefined ? [root] : [root, since], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const pending = new Set<string>();
    let closed = false,
      ready = false,
      latest = "";
    let debounce: NodeJS.Timeout | undefined;
    let deadline: NodeJS.Timeout | undefined;
    let lastChange = 0;
    let startup = setTimeout(offline, 10000);

    function stop() {
      if (closed) return;
      closed = true;
      clearTimeout(startup);
      clearTimeout(debounce);
      clearTimeout(deadline);
      pending.clear();
      reader.close();
      child.stdin.end();
      if (child.exitCode == null && child.signalCode == null) child.kill();
    }
    this.stop = stop;

    function flush() {
      clearTimeout(debounce);
      clearTimeout(deadline);
      debounce = deadline = undefined;
      if (closed || !pending.size) return;
      const paths = [...pending];
      pending.clear();
      callbacks.batch(paths, latest);
      latest = "";
    }
    function offline() {
      if (closed) return;
      flush();
      if (closed) return;
      stop();
      callbacks.offline();
    }
    function afterQuiet() {
      const remaining = 400 - (Date.now() - lastChange);
      if (remaining <= 0) flush();
      else debounce = setTimeout(afterQuiet, remaining);
    }

    child.on("error", offline);
    child.on("close", offline);
    child.stdin.on("error", offline);
    reader.on("error", offline);
    reader.on("line", (line) => {
      if (closed) return;
      let row: unknown;
      try {
        row = JSON.parse(line);
      } catch {
        return offline();
      }
      if (!Array.isArray(row)) return offline();
      const [type, id, raw, flags] = row;
      if (typeof id !== "string" || !/^\d{1,20}$/.test(id)) return offline();
      if (!ready) {
        if (type !== "ready" || id === "0") return offline();
        ready = true;
        clearTimeout(startup);
        if (since !== undefined) startup = setTimeout(offline, 30000);
        callbacks.ready(id);
        return;
      }
      if (type === "reset") {
        stop();
        // Flag 2: the stream was too slow. Not after a loss in the kernel (4),
        // wrapped IDs (8) or a moved root (32): then the history is not complete.
        callbacks.reset(typeof raw === "number" && (raw & 2) !== 0 && (raw & 44) === 0);
      } else if (type === "history") {
        // ready is the current system ID, not the checkpoint of a replay.
        // The parent must receive every earlier change before history().
        clearTimeout(startup);
        flush();
        if (!closed) callbacks.history();
      } else if (type === "change") {
        if (typeof raw !== "string" || !raw.startsWith("/") || raw.includes("\0") || !Number.isInteger(flags))
          return offline();
        const path = select(raw);
        if (!path) return;
        if ((Number(flags) & 1) !== 0) {
          if (path === root || !callbacks.subtree) {
            stop();
            callbacks.reset(false);
            return;
          }
          callbacks.subtree(path);
        }
        pending.add(path);
        if (!latest || id.length > latest.length || (id.length === latest.length && id > latest)) latest = id;
        if (pending.size >= 8192) return flush();
        deadline ??= setTimeout(flush, 2000);
        // FSEvents itself delivers bursts about 300 ms apart. Recheck the
        // last timestamp instead of allocating a fresh timer for every file.
        lastChange = Date.now();
        debounce ??= setTimeout(afterQuiet, 400);
      } else offline();
    });
  }

  close() {
    this.stop();
  }
}
