import { useEffect, useState } from "react";
import { mark, type Entry, type Tag, type Mark, type Page } from "./model.ts";

const storageKey = "disk-map:marks:1";
const sync = "disk-map:sync";
function valid(m: unknown): m is Mark {
  if (!m || typeof m !== "object") return false;
  const item = m as Partial<Mark>;
  return (
    typeof item.path === "string" &&
    item.path.startsWith("/") &&
    typeof item.name === "string" &&
    (item.bytes === null || (typeof item.bytes === "number" && item.bytes >= 0)) &&
    (item.kind === "dir" || item.kind === "file" || item.kind === "link") &&
    typeof item.issues === "number" &&
    (item.tag === "discuss" || item.tag === "remove")
  );
}
function read(): Mark[] {
  const values: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
  if (!Array.isArray(values) || !values.every(valid)) throw new Error();
  return values;
}
function store(next: Mark[]) {
  localStorage.setItem(storageKey, JSON.stringify(next));
  window.dispatchEvent(new Event(sync));
}
export function useLibrary(page?: Page) {
  const [marks, setMarks] = useState<Mark[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    const load = () => {
      try {
        setMarks(read());
        setError("");
      } catch {
        setError("Could not read the marks from local storage.");
      }
    };
    load();
    window.addEventListener(sync, load);
    window.addEventListener("storage", load);
    return () => {
      window.removeEventListener(sync, load);
      window.removeEventListener("storage", load);
    };
  }, []);
  // A user can mark a directory before its size arrives.
  useEffect(() => {
    if (!page || page.state === "error") return;
    const ready = new Map(page.entries.filter((e) => e.bytes !== null).map((e) => [e.path, e]));
    try {
      let changed = false;
      const next = read().map((old) => {
        const fresh = ready.get(old.path);
        if (!fresh || old.kind !== fresh.kind || (old.bytes === fresh.bytes && old.issues === fresh.issues)) return old;
        changed = true;
        return { ...old, bytes: fresh.bytes, issues: fresh.issues };
      });
      if (changed) store(next);
    } catch {
      setError("Could not update the sizes of the marks.");
    }
  }, [page]);
  function toggle(row: Entry, tag: Tag) {
    try {
      store(mark(read(), row, tag));
    } catch {
      setError("Could not save the mark.");
    }
  }
  return { marks, toggle, error };
}
