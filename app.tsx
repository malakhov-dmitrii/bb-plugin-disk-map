import { useState, useEffect, useRef, useMemo, type KeyboardEvent } from "react";
import { definePluginApp, useComposer } from "@get-bb/plugin-sdk/app";
import { FolderInfo, Volume, skipped, useFolder, volumeSize } from "./Folder";
import { DiskMap, colorFor } from "./Map";
import { draft, formatBytes, parent, PAGE, summarize, type Entry, type Tag, type Slice } from "./model";
import { useLibrary } from "./library";
import { Icon } from "./Icon";
import "./style.css";

const label = { remove: "To remove", discuss: "To discuss" };
type View = "tree" | Tag;
const nameOf = (path: string) => path.split("/").pop() || "Mac";
const fmt = (item: Entry) =>
  item.bytes === null
    ? item.issues
      ? "—"
      : "…"
    : item.issues && !item.bytes
      ? "—"
      : (item.issues ? "≥ " : "") + formatBytes(item.bytes);

export function DiskPanel() {
  const composer = useComposer();
  const [view, setView] = useState<View>("tree");
  const tree = view === "tree";
  const panel = useRef<HTMLDivElement>(null);
  const { page, request, change, error, stop, disk, last } = useFolder(panel, tree);
  const { path, offset, query } = request;
  const { marks, toggle, error: storageError } = useLibrary(page?.stale ? undefined : page);
  const [cursor, select] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [showFilter, filter] = useState(false);
  const [notice, inform] = useState("");
  const [showMap, setMap] = useState(true);
  const scroll = useRef<HTMLDivElement>(null);
  const lists = useMemo(
    () => ({ remove: marks.filter((m) => m.tag === "remove"), discuss: marks.filter((m) => m.tag === "discuss") }),
    [marks],
  );
  const tags = useMemo(() => new Map(marks.map((m) => [m.path, m.tag])), [marks]);
  const rows: Entry[] = tree ? (page?.entries ?? []) : lists[view];
  const current = rows.findIndex((e) => e.path === cursor);
  const slices = useMemo(
    () =>
      page?.entries.flatMap((row) => (row.bytes !== null && row.bytes > 0 ? [{ ...row, bytes: row.bytes }] : [])) ?? [],
    [page],
  );
  const progress = page?.state === "scanning";
  const hasParent = !!path && path !== "/";
  const focus = () => panel.current?.focus({ preventScroll: true });
  useEffect(() => {
    if (!notice) return;
    const timeout = setTimeout(() => inform(""), 2800);
    return () => clearTimeout(timeout);
  }, [notice]);
  function switchView(next: View) {
    setView(next);
    select(null);
    setHover(null);
    filter(next === "tree" && !!query);
    scroll.current?.scrollTo(0, 0);
    focus();
  }
  function go(next: string, selected: string | null = null, needle = "", start = 0) {
    switchView("tree");
    select(selected);
    change(next, start, needle);
    filter(!!needle);
  }
  function up() {
    if (!tree) {
      switchView("tree");
      return;
    }
    if (path) go(hasParent ? parent(path) : "", path);
  }
  function pick(row: Entry) {
    if (row.kind === "dir") go(row.path);
    else if (!tree || parent(row.path) !== path) go(parent(row.path), row.path, row.name);
    else {
      select(row.path);
      focus();
    }
  }
  function sector(target: string) {
    function find(nodes: Slice[]): Slice | undefined {
      for (const node of nodes) {
        if (node.path === target) return node;
        if (node.children && target.startsWith(node.path + "/")) return find(node.children);
      }
    }
    return find(slices);
  }
  function pickSector(target: string) {
    const node = sector(target);
    if (node) pick(node);
  }
  function tag(row: Entry, t: Tag) {
    toggle(row, t);
    const index = rows.indexOf(row);
    select(tree ? row.path : (rows[index + 1]?.path ?? rows[index - 1]?.path ?? null));
    focus();
  }
  function key(e: KeyboardEvent<HTMLDivElement>) {
    if (e.metaKey || e.ctrlKey || e.altKey || e.nativeEvent.isComposing) return;
    if (e.target instanceof HTMLInputElement) {
      if (e.key === "Escape") {
        filter(false);
        if (query) change(path);
        focus();
        e.stopPropagation();
      }
      return;
    }
    if (e.target instanceof HTMLButtonElement && (e.key === "Enter" || e.key === " ")) return;
    const chosen = hover ? (rows.find((row) => row.path === hover) ?? sector(hover)) : cursor ? rows[current] : rows[0];
    const down = e.key === "ArrowDown";
    if (down || e.key === "ArrowUp") {
      if (!rows.length) return;
      const i = Math.min(rows.length - 1, Math.max(0, current + (down ? 1 : -1)));
      select(rows[i].path);
      setHover(null);
      scroll.current?.querySelectorAll(".dm-item")[i]?.scrollIntoView({ block: "nearest" });
      focus();
    } else if (e.key === "ArrowLeft" || e.key === "Backspace") up();
    else if (e.key === "Escape") {
      if (!tree) switchView("tree");
      else select(null);
    } else if (e.key === "/" && tree && path) filter(true);
    else if (chosen && (e.key === "ArrowRight" || e.key === "Enter")) pick(chosen);
    else if (chosen && (e.code === "KeyD" || e.key === " ")) {
      if (!e.repeat) tag(chosen, e.key === " " ? "discuss" : "remove");
    } else return;
    e.preventDefault();
    e.stopPropagation();
  }
  const status = storageError || error || notice;
  const summary = tree ? null : summarize(lists[view]);
  return (
    <div className="dm" tabIndex={0} ref={panel} onKeyDown={key} aria-label="Disk Map">
      <div className="dm-tabs">
        <button aria-pressed={tree} onClick={() => switchView("tree")}>
          Overview
        </button>
        {(["remove", "discuss"] as const).map((t) => (
          <button key={t} aria-pressed={view === t} onClick={() => switchView(t)}>
            {label[t]} <b>{lists[t].length}</b>
          </button>
        ))}
      </div>
      {(!tree || path) && <Volume disk={disk} path={tree ? path : ""} page={tree ? page : undefined} />}
      {tree && !path && (
        <div className="dm-start">
          <div className="dm-capacity">
            <div
              className="dm-gauge"
              style={{
                background:
                  "conic-gradient(#16b5a5 " +
                  (disk && disk.total ? (100 * disk.free) / disk.total : 0) +
                  "%,var(--muted) 0)",
              }}
            >
              <div>
                <small>Free</small>
                <strong>{disk?.total ? volumeSize(disk.free) : "—"}</strong>
                <small>{disk?.total ? "of " + volumeSize(disk.total) : "No data"}</small>
              </div>
            </div>
          </div>
          {disk?.total ? <div className="dm-used">Used {volumeSize(disk.total - disk.free)}</div> : null}
          {last && (
            <button className="dm-root" onClick={() => go(last)} title={last}>
              <Icon name="recent" />
              <span className="dm-name">
                <div>Continue</div>
                <small dir="rtl">
                  <bdi>{last}</bdi>
                </small>
              </span>
              <Icon name="next" />
            </button>
          )}
          <h3>Where to look</h3>
          {(
            [
              ["drive", "Whole Mac", "/"],
              ["home", "Home", disk?.home],
              ["dir", "Downloads", disk?.home && disk.home + "/Downloads"],
              ["drive", "External volumes", "/Volumes"],
            ] as const
          ).map(([icon, title, value]) => (
            <button className="dm-root" key={title} disabled={!value} onClick={() => value && go(value)}>
              <Icon name={icon} />
              {title}
              <Icon name="next" />
            </button>
          ))}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (input.startsWith("/")) go(input.replace(/\/+$/, "") || "/");
            }}
          >
            <input
              aria-label="Full folder path"
              placeholder="/path/to/folder"
              value={input}
              maxLength={4096}
              onChange={(e) => setInput(e.target.value)}
            />
            <button disabled={!input.startsWith("/")}>Open</button>
          </form>
          <small>A scan reads only names and sizes. Marks never delete files.</small>
        </div>
      )}
      {tree && path && (
        <>
          <div className="dm-tools">
            <button title="Choose a disk" onClick={() => go("")}>
              <Icon name="drive" />
            </button>
            <button title="Up (←)" onClick={up}>
              <Icon name="back" />
            </button>
            <div className="dm-crumb" title={path}>
              <bdi>{path}</bdi>
            </div>
            <button
              title="Search this folder (/)"
              aria-pressed={showFilter}
              onClick={() => {
                filter(!showFilter);
                if (query) change(path);
              }}
            >
              <Icon name="search" />
            </button>
            <button
              title={showMap ? "Hide the map" : "Show the map"}
              aria-pressed={showMap}
              onClick={() => setMap(!showMap)}
            >
              <Icon name="pie" />
            </button>
            {progress && (
              <button title="Stop" aria-label="Stop" onClick={() => void stop()}>
                <Icon name="stop" />
              </button>
            )}
            <button
              title="Refresh. Hold Shift to rescan the whole map from scratch"
              aria-label="Refresh"
              disabled={progress}
              onClick={(e) => change(path, offset, query, true, e.shiftKey)}
            >
              <Icon name="refresh" />
            </button>
          </div>
          {showFilter && (
            <input
              className="dm-filter"
              autoFocus
              maxLength={1024}
              placeholder="Name in this folder"
              value={query}
              onChange={(e) => {
                select(null);
                change(path, 0, e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  select(rows[0]?.path ?? null);
                  focus();
                }
              }}
            />
          )}
          {showMap && !query && !offset && (slices.length > 0 || progress) && (
            <div className="dm-map">
              <DiskMap
                key={path}
                items={slices}
                title={nameOf(path)}
                total={page?.total ?? 0}
                partial={progress || !!page?.issues || page?.state === "stopped"}
                selected={hover || cursor}
                onHover={setHover}
                onPick={pickSector}
                canUp={hasParent}
                onUp={up}
              />
            </div>
          )}
          <FolderInfo page={page} disk={disk} query={query} error={error} />
        </>
      )}
      {summary && !tree && (
        <div className="dm-summary">
          <strong>
            {summary.partial && summary.bytes === 0 ? "—" : (summary.partial ? "≥ " : "") + formatBytes(summary.bytes)}
          </strong>
          <small>{view === "remove" ? "Candidates · files stay in place" : "To talk over with an agent"}</small>
          {view === "discuss" && !!rows.length && (
            <button
              onClick={() => {
                try {
                  composer.insert(draft(lists.discuss), { at: "end", block: true });
                  composer.focus();
                  inform("Added to the draft");
                } catch {
                  inform("Could not add to the draft");
                }
              }}
            >
              To draft
            </button>
          )}
        </div>
      )}
      {(!tree || path) && (
        <div ref={scroll} className="dm-list">
          {!tree && !rows.length && (
            <div className="dm-empty">
              Pick a file or folder in Overview and press <kbd>{view === "remove" ? "D" : "Space"}</kbd>
            </div>
          )}
          {rows.map((row, i) => {
            const t = tags.get(row.path);
            const active = row.path === cursor;
            const lit = hover === row.path || hover?.startsWith(row.path + "/");
            return (
              <div
                className="dm-item"
                key={row.path}
                data-active={active}
                data-lit={!!lit}
                onMouseEnter={() => setHover(row.path)}
                onMouseLeave={() => setHover(null)}
              >
                <button className="dm-open" title={row.path} onClick={() => pick(row)}>
                  <span style={{ color: tree && !query && !offset ? colorFor(i) : "var(--muted-foreground)" }}>
                    <Icon name={row.kind} />
                  </span>
                  <div className="dm-name">
                    <div dir="auto">{row.name}</div>
                    {!tree && <small>{parent(row.path)}</small>}
                  </div>
                  <span className="dm-size" title={row.issues ? skipped : undefined}>
                    {row.bytes === null && !progress ? "—" : fmt(row)}
                  </span>
                </button>
                {(["remove", "discuss"] as const).map((tagName) => (
                  <button
                    key={tagName}
                    className={"dm-tag " + tagName}
                    title={label[tagName] + (tagName === "remove" ? " (D)" : " (Space)")}
                    aria-label={label[tagName] + " · " + row.name}
                    aria-pressed={tagName === t}
                    onClick={() => tag(row, tagName)}
                  >
                    <Icon name={tagName} />
                  </button>
                ))}
              </div>
            );
          })}
        </div>
      )}
      {tree && page && (offset > 0 || page.count > PAGE) && (
        <div className="dm-pages">
          <button disabled={!offset} onClick={() => go(path, null, query, offset - PAGE)}>
            ← Previous
          </button>
          {offset + 1}–{offset + rows.length} of {page.count}
          <button disabled={offset + PAGE >= page.count} onClick={() => go(path, null, query, offset + PAGE)}>
            Next →
          </button>
        </div>
      )}
      {status && (
        <div className="dm-info" role="status">
          {status}
        </div>
      )}
      {tree && !!path && current >= 0 && (
        <div className="dm-detail">
          <span>{rows[current].path}</span>
          <button
            title="Copy path"
            onClick={() =>
              navigator.clipboard.writeText(rows[current].path).then(
                () => inform("Path copied"),
                () => inform("No access to the clipboard"),
              )
            }
          >
            <Icon name="copy" />
          </button>
        </div>
      )}
      {(!tree || path) && (
        <div className="dm-keys">
          <span>
            <kbd>←</kbd> <kbd>→</kbd> folders
          </span>
          <span>
            <kbd>D</kbd> to remove
          </span>
          <span>
            <kbd>Space</kbd> to discuss
          </span>
        </div>
      )}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_tab({
    context: { kind: "thread" },
    availability: "fixed",
    id: "disk",
    title: "Disk",
    icon: "disk-map/disk",
    layout: "flush",
    component: DiskPanel,
  });
});
