import { execFile } from "node:child_process";
import { statfs } from "node:fs/promises";
import { promisify } from "node:util";
import type { Page } from "./model.ts";

const run = promisify(execFile);
const mounts = ["/System/Volumes/VM", "/System/Volumes/Preboot", "/System/Volumes/Update"];
export function serviceBytes(text: string) {
  const seen = new Set<string>();
  let sum = 0;
  for (const row of text.split("\n")) {
    const [device, , used, , , path] = row.trim().split(/\s+/);
    if (!mounts.includes(path) || !device.startsWith("/dev/") || seen.has(device) || !/^\d+$/.test(used)) continue;
    seen.add(device);
    sum += Number(used) * 1024;
  }
  return sum;
}
export async function capacity(root: string, cache: number): Promise<NonNullable<Page["volume"]>> {
  const f = await statfs(root);
  const result = { total: f.blocks * f.bsize, free: f.bavail * f.bsize };
  if (root !== "/") return result;
  try {
    const { stdout } = await run("/bin/df", ["-kP", ...mounts], { timeout: 2000 });
    return { ...result, system: serviceBytes(stdout), cache };
  } catch {
    return { ...result, cache };
  }
}
