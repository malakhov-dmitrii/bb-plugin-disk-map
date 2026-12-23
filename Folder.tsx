import { useEffect, useRef, useState, type RefObject } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server.ts";
import { formatBytes, type Page } from "./model";

type Disk = { home: string; free: number; total: number };
const lastKey = "disk-map:last-local:1";
const pickerKey = "disk-map:show-picker:1";
const localPath = (path: string) =>
  path.startsWith("/") &&
  path.length <= 4096 &&
  !path.includes("\0") &&
  !path.includes("//") &&
  !/(?:^|\/)\.{1,2}(?:\/|$)/.test(path) &&
  !/^\/(Volumes|System\/Volumes|Network|net|mnt)(\/|$)/i.test(path);

function lastFolder() {
  try {
    const path = localStorage.getItem(lastKey);
    if (path && localPath(path)) return path;
  } catch {
    // The folder picker also works in a client without local storage.
  }
}

function resumeFolder(root?: string) {
  if (!root || !localPath(root)) return;
  try {
    if (localStorage.getItem(pickerKey) === "1") return;
  } catch {
    return;
  }
  const last = lastFolder();
  return last && (root === "/" || last.startsWith(root + "/")) ? last : root;
}

// While a saved index opens, the scanner may briefly provide names without
// sizes. Keep the same folder's last usable map until measurements arrive.
function keepMap(previous: Page | undefined, next: Page): Page {
  if (
    next.state !== "scanning" ||
    previous?.path !== next.path ||
    !previous.entries.some((entry) => entry.bytes !== null) ||
    next.entries.some((entry) => entry.bytes !== null)
  )
    return next;
  return {
    ...next,
    stale: true,
    entries: previous.entries,
    total: previous.total,
    count: previous.count,
    issues: previous.issues,
    updated: previous.updated,
  };
}

export function useFolder(panel: RefObject<HTMLDivElement | null>, tree: boolean) {
  const rpc = useRpc<typeof rpcContract>();
  const client = useRef(rpc);
  // A host rerender may replace its RPC handle. It must not restart a scan.
  useEffect(() => {
    client.current = rpc;
  }, [rpc]);
  const [request, set] = useState({ path: "", offset: 0, query: "", refresh: false, full: false });
  const [page, update] = useState<Page>();
  const [disk, setDisk] = useState<Disk>();
  const [last, remember] = useState(lastFolder);
  const [error, fail] = useState("");
  const [visible, show] = useState(true);
  const started = useRef<typeof request | null>(null);
  const navigated = useRef(false);
  const resuming = useRef<string | undefined>(undefined);
  const recent = useRef(new Map<string, Page>());
  useEffect(() => {
    let intersects = true;
    const check = () => show(intersects && document.visibilityState !== "hidden");
    const observer =
      typeof IntersectionObserver === "undefined"
        ? null
        : new IntersectionObserver(([entry]) => {
            intersects = entry.isIntersecting;
            check();
          });
    if (panel.current) observer?.observe(panel.current);
    check();
    document.addEventListener("visibilitychange", check);
    return () => {
      observer?.disconnect();
      document.removeEventListener("visibilitychange", check);
    };
  }, [panel]);
  useEffect(() => {
    if (!visible) return;
    if (resuming.current === request.path) {
      resuming.current = undefined;
      return;
    }
    let active = true;
    client.current.call("initial").then(
      (value) => {
        if (!active) return;
        setDisk(value);
        if (navigated.current) return;
        navigated.current = true;
        const path = resumeFolder(value.resume);
        if (tree && path) {
          resuming.current = path;
          set({ path, query: "", offset: 0, refresh: false, full: false });
        }
      },
      () => {
        if (active) setDisk(undefined);
      },
    );
    return () => {
      active = false;
    };
  }, [request.path, visible, tree]);
  useEffect(() => {
    if (!visible || !tree || !request.path) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let interval = 55;
    let version: string | undefined;
    let saved = false;
    // An active scan streams partial pages. At rest compare only the revision;
    // navigation or a hidden tab cancels the timer and ignores any late RPC.
    async function poll() {
      try {
        const result = await client.current.call("revision", { path: request.path });
        if (!active || typeof result?.version !== "string") return;
        if (version !== undefined && version !== result.version) return void read(false);
        version = result.version;
      } catch {
        // Older plugin servers may only support manual refresh.
      }
      if (active) timer = setTimeout(poll, 2000);
    }
    async function read(refresh: boolean) {
      try {
        const result = await client.current.call("browse", { ...request, refresh, full: refresh && request.full });
        if (!active) return;
        fail("");
        version = result.version;
        update((previous) => keepMap(previous, result));
        if (!saved && result.state !== "error" && localPath(result.path)) {
          saved = true;
          remember(result.path);
          try {
            localStorage.setItem(lastKey, result.path);
            localStorage.removeItem(pickerKey);
          } catch {
            /* Optional shortcut. */
          }
        }
        if (result.state === "scanning") {
          timer = setTimeout(() => read(false), interval);
          interval = Math.min(400, interval * 2);
        } else if (result.state === "done") {
          if (!request.query && !request.offset && !result.message) {
            const cache = recent.current;
            cache.delete(request.path);
            cache.set(request.path, result);
            if (cache.size > 6) cache.delete(cache.keys().next().value!);
          }
          timer = setTimeout(poll, 2000);
        }
      } catch {
        if (active) fail("The scanner does not answer. Refresh the folder.");
      }
    }
    void read(request.refresh && started.current !== request);
    started.current = request;
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [request, tree, visible]);

  function change(path: string, offset = 0, query = "", refresh = false, full = false) {
    navigated.current = true;
    if (!localPath(path)) {
      try {
        localStorage.setItem(pickerKey, "1");
      } catch {
        /* Optional preference. */
      }
    }
    const previous = refresh ? page : !query && !offset ? recent.current.get(path) : undefined;
    update(previous ? { ...previous, stale: true } : undefined);
    fail("");
    set({ path, offset, query, refresh, full });
  }
  async function stop() {
    try {
      await rpc.call("stop", { path: request.path });
    } catch {
      fail("Could not stop the scan.");
    }
  }
  return { page, disk, last, request, change, error, stop };
}

const GiB = 1024 ** 3;
const volumeRoot = (path: string) => path === "/" || /^\/Volumes\/[^/]+$/.test(path);
export function volumeSize(bytes: number) {
  return bytes < GiB ? formatBytes(bytes) : (bytes / GiB).toLocaleString("en-US", { maximumFractionDigits: 1 }) + " GiB";
}

export function Volume({ disk, page, path }: { disk?: Disk; page?: Page; path: string }) {
  const volume = page?.volume ?? (localPath(path) || !path ? disk : undefined);
  const known = volume && volume.total > 0 && volume.free <= volume.total;
  const used = known ? volume.total - volume.free : undefined;
  const name = path.match(/^\/Volumes\/([^/]+)/)?.[1] ?? "Mac";
  return (
    <div className="dm-volume" aria-label={"Volume " + name}>
      {(
        [
          [name, known ? volume.total : undefined],
          ["Used", used],
          ["Free", known ? volume.free : undefined],
        ] as const
      ).map(([label, bytes]) => (
        <div
          key={label}
          title={bytes === undefined ? "No data about this volume" : label + " · " + bytes.toLocaleString("en-US") + " bytes"}
        >
          <small>{label}</small>
          <b>{bytes === undefined ? "—" : volumeSize(bytes)}</b>
        </div>
      ))}
      <div className="dm-meter">
        {known && <div style={{ width: (100 * (volume.total - volume.free)) / volume.total + "%" }} />}
      </div>
    </div>
  );
}

export const skipped =
  "Skipped: cloud files not downloaded to this Mac, mount points of other volumes, items without read access and read errors.";

const operations = {
  walk: "Scanning",
  index: "Building the map",
  restore: "Opening the saved map",
  update: "Updating the map",
};

function remaining(seconds: number) {
  if (seconds < 1) return "< 1 s";
  if (seconds < 60) return "≈ " + Math.ceil(seconds) + " s";
  if (seconds < 3600) return "≈ " + Math.ceil(seconds / 60) + " min";
  return "≈ " + (seconds / 3600).toLocaleString("en-US", { maximumFractionDigits: 1 }) + " h";
}

function VolumeDetails({ delta, volume }: { delta: number; volume?: Page["volume"] }) {
  const { system, cache } = volume ?? {};
  if (system === undefined && cache === undefined) return null;
  const remainder = delta - (system ?? 0) - (cache ?? 0);
  return (
    <dl className="dm-breakdown">
      {system !== undefined && (
        <>
          <dt title="VM, Preboot, Update">APFS system volumes</dt>
          <dd>{volumeSize(system)}</dd>
        </>
      )}
      {cache !== undefined && (
        <>
          <dt>Map index</dt>
          <dd>{volumeSize(cache)}</dd>
        </>
      )}
      <dt>{remainder < 0 ? "Above used space" : "Still unexplained"}</dt>
      <dd>{volumeSize(Math.abs(remainder))}</dd>
    </dl>
  );
}

function Coverage({
  bytes,
  target,
  root,
  done,
  volume,
}: {
  bytes?: number;
  target: number;
  root: boolean;
  done: boolean;
  volume?: Page["volume"];
}) {
  const delta = bytes === undefined ? undefined : target - bytes;
  const ratio = bytes !== undefined && target > 0 ? bytes / target : undefined;
  const size = bytes === undefined ? "…" : volumeSize(bytes);
  const value = target >= GiB && bytes !== undefined && bytes >= GiB ? size.replace(" GiB", "") : size;
  const text = `Mapped ${value} of ${volumeSize(target)}${root ? " used" : " in the last snapshot"}`;
  return (
    <div className="dm-coverage">
      <b>{text}</b>
      <progress
        max={1}
        value={ratio === undefined ? undefined : Math.min(1, ratio)}
        aria-label={root ? "Share of used space found in the tree" : "Share of the folder's last size"}
        aria-valuetext={text}
      />
      {delta !== undefined && (
        <div className="dm-info">
          {root && done ? (
            <details className="dm-gap">
              <summary
                title="Why do the files not add up to the used space?"
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") event.stopPropagation();
                }}
              >
                {delta < 0 ? "Above used space" : "Not mapped"} <b>{volumeSize(Math.abs(delta))}</b>
              </summary>
              <VolumeDetails delta={delta} volume={volume} />
              <div>
                The tree holds {size}. Files without read access, snapshots, clones and other APFS volumes can explain the gap.
              </div>
            </details>
          ) : (
            <span>
              {root
                ? delta < 0
                  ? "Above used space"
                  : "Not mapped"
                : delta < 0
                  ? "Above the last size by"
                  : "Left to the last size"}{" "}
              <b>{volumeSize(Math.abs(delta))}</b>
            </span>
          )}
          {ratio !== undefined && (
            <span title={root ? "Share of used space" : "Share of the last size"}>
              {(ratio * 100).toLocaleString("en-US", { maximumFractionDigits: 1 })}%
            </span>
          )}
        </div>
      )}
    </div>
  );
}

function ScanProgress({ page, scanPath, target }: { page: Page; scanPath: string; target?: number }) {
  const stats = page.progress;
  const root = volumeRoot(scanPath);
  const nested = scanPath !== page.path;
  const action = stats ? operations[stats.phase] : "Starting the scan";
  const objects = stats?.objects ?? page.indexed;
  const expected = stats?.expected;
  const portion =
    target === undefined && stats && expected && stats.objects < expected ? stats.objects / expected : undefined;
  const estimate = portion === undefined ? "" : "≈ " + Math.floor(portion * 100) + "%";
  const eta = stats?.seconds;
  const measured = stats
    ? stats.bytes || stats.objects
      ? stats.bytes
      : undefined
    : !nested && !page.stale && page.total > 0
      ? page.total
      : undefined;
  const branch = nested
    ? [scanPath === "/" ? "Whole Mac" : scanPath, stats?.branch].filter(Boolean).join(" · ")
    : stats?.branch;
  return (
    <div className="dm-progress" aria-live="off">
      <div className="dm-phase">
        <b>{action}</b>
        <bdi title={branch}>{branch}</bdi>
        {estimate && <span title="Estimate from the number of items in the last map">{estimate}</span>}
        {eta !== undefined && <span title="Time left, about">{remaining(eta)}</span>}
      </div>
      {target !== undefined ? (
        <Coverage bytes={measured} target={target} root={root} done={false} />
      ) : (
        <progress max={1} value={portion} aria-label={action} />
      )}
      {!!objects && (
        <div className="dm-info">
          <span>
            Items <b>{objects.toLocaleString("en-US")}</b>
          </span>
          {target === undefined && !!stats?.bytes && <span>≈ {formatBytes(stats.bytes)}</span>}
        </div>
      )}
      {stats && (stats.folders > 0 || stats.pending > 0) && (
        <div className="dm-info">
          <span>Folders scanned {stats.folders.toLocaleString("en-US")}</span>
          <span title="The queue grows as new folders are found">
            In queue {stats.pending.toLocaleString("en-US")}
          </span>
        </div>
      )}
    </div>
  );
}

export function FolderInfo({ page, disk, query, error }: { page?: Page; disk?: Disk; query: string; error: string }) {
  if (!page)
    return (
      <div className="dm-info" role="status">
        {error ? "" : "Opening…"}
      </div>
    );
  const root = volumeRoot(page.path);
  const scanning = page.state === "scanning";
  const background = scanning && page.stale && page.progress?.phase === "update";
  const incomplete = !!page.issues || page.state !== "done";
  const hasSize = page.total > 0 || (!incomplete && !page.message && !root);
  const scanPath = page.progress?.root || page.path;
  const volume = page.volume ?? (scanPath === "/" || page.path === "/" ? disk : undefined);
  const used = volume && volume.total > 0 && volume.free <= volume.total ? volume.total - volume.free : undefined;
  const target = volumeRoot(scanPath) ? used : page.progress?.expectedBytes || undefined;
  let state = query ? "Nothing found" : "Empty folder";
  if (page.count) state = (query ? "Found " : "Items ") + page.count.toLocaleString("en-US");
  if (page.state === "stopped") state = "Stopped";
  if (scanning) state = "";
  if (page.stale) state = page.state === "stopped" ? "Stopped · last snapshot" : "Last snapshot";
  if (background) state = "Updating · last snapshot";
  return (
    <div className="dm-folder" role="status">
      {scanning && !background && <ScanProgress page={page} scanPath={scanPath} target={target} />}
      {(page.message || state || !!page.issues) && (
        <div className="dm-info">
          <span>{[page.message, (!page.message || page.stale) && state].filter(Boolean).join(" · ")}</span>
          {!!page.issues && <span title={skipped}>Skipped {page.issues.toLocaleString("en-US")}</span>}
          {page.monitoring && page.state === "done" && !page.stale && (
            <span title="Watching for file changes">Live</span>
          )}
        </div>
      )}
      {(!scanning || background) && root && used !== undefined && hasSize ? (
        <div className="dm-reconcile">
          <Coverage root bytes={page.total} target={used} done volume={page.path === "/" ? page.volume : undefined} />
        </div>
      ) : (
        (!scanning || background || target === undefined || scanPath !== page.path) &&
        (!page.message || hasSize) && (
          <div className="dm-info">
            <span>
              {root ? "In the tree" : "In this folder"}{" "}
              <b title="Sum of the measured files and folders">
                {hasSize
                  ? (page.stale ? "≈ " : incomplete ? "≥ " : "") +
                    (root ? volumeSize(page.total) : formatBytes(page.total))
                  : scanning
                    ? "…"
                    : "—"}
              </b>
            </span>
          </div>
        )
      )}
    </div>
  );
}
