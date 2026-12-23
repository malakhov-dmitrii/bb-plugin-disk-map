import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { homedir } from "node:os";
import { statfs } from "node:fs/promises";
import { z } from "zod";
import { DiskIndex } from "./indexer.ts";

const path = z
  .string()
  .min(1)
  .max(4096)
  .startsWith("/")
  .refine((v) => !v.includes("\0"));
const kind = z.enum(["dir", "file", "link"]);
const size = z.number().nonnegative();
const leaf = z.object({ path, name: z.string(), bytes: size, kind, issues: size });
const branch = leaf.extend({ children: z.array(leaf).optional() });
const entry = leaf.extend({ bytes: size.nullable(), issues: size, children: z.array(branch).optional() });
const page = z.object({
  volume: z.object({ total: size, free: size, system: size.optional(), cache: size.optional() }).optional(),
  stale: z.boolean().optional(),
  monitoring: z.boolean().optional(),
  indexed: size.optional(),
  version: z.string().optional(),
  progress: z
    .object({
      root: path,
      objects: size,
      folders: size,
      pending: size,
      bytes: size,
      branch: z.string(),
      expected: size.optional(),
      expectedBytes: size.optional(),
      seconds: size.optional(),
      phase: z.enum(["walk", "index", "restore", "update"]),
    })
    .optional(),
  path,
  entries: z.array(entry),
  total: size,
  count: size,
  issues: size,
  state: z.enum(["scanning", "done", "stopped", "error"]),
  message: z.string(),
  updated: size,
});
export const rpcContract = defineRpcContract({
  cacheState: {
    input: z.null(),
    output: z.object({
      source: z.string(), reason: z.string(), ms: size, rss: size, peak: size, reread: size,
      retained: z.boolean(), busy: z.boolean(), release: z.string(), sessions: size, idleMs: size,
    }),
  },
  revision: { input: z.object({ path }).strict(), output: z.object({ version: z.string() }) },
  initial: { input: z.null(), output: z.object({ home: path, total: size, free: size, resume: path.optional() }) },
  browse: {
    input: z
      .object({
        path,
        query: z.string().max(1024).optional(),
        offset: z.number().int().nonnegative().optional(),
        refresh: z.boolean().optional(),
        full: z.boolean().optional(),
      })
      .strict(),
    output: page,
  },
  stop: { input: z.object({ path }).strict(), output: z.null() },
});

export default function plugin(bb: BbPluginApi) {
  const folders = new DiskIndex(bb.storage?.experimental_directory());
  bb.onDispose(() => folders.dispose());
  bb.rpc.register(rpcContract, {
    cacheState: () => folders.cacheState(),
    revision: ({ path }) => ({ version: folders.revision(path) }),
    async initial() {
      const home = homedir();
      const stat = await statfs(home);
      const resume = await folders.resume();
      return { home, total: stat.blocks * stat.bsize, free: stat.bavail * stat.bsize, ...(resume ? { resume } : {}) };
    },
    browse: (input) => folders.browse(input),
    stop: ({ path }) => {
      folders.stop(path);
      return null;
    },
  });
}
