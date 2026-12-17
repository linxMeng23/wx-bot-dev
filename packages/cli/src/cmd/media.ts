import { readFileSync } from "node:fs";
import { parseConfig } from "../config.ts";
import { parseFlags, usageLines } from "../flags.ts";
import { DEFAULT_MEDIA_ENTRY_LIMIT, MAX_MEDIA_ENTRY_LIMIT, inspectMedia } from "../media-inventory.ts";

const SPEC = {
  "older-than-days": { type: "int", usage: "older bucket: mtime strictly before N × 24h ago", default: 30 },
  "max-entries": { type: "int", usage: "maximum directory entries to inspect (counts directories too)", default: DEFAULT_MEDIA_ENTRY_LIMIT },
} as const;
const USAGE = `usage: wx-bot media inspect [--older-than-days 30] [--max-entries 100000]
${usageLines(SPEC)}
Prints aggregate JSON and does not change anything. Logical bytes are not reclaimable
space. No message content, filenames, or reference information are returned.
`;

export function cmdMedia(configPath: string, args: string[], nowMs = Date.now()): number {
  if (!args.length || args[0] === "-h" || args[0] === "--help") {
    process.stdout.write(USAGE);
    return args.length ? 0 : 2;
  }
  if (args[0] !== "inspect") { process.stderr.write(USAGE); return 2; }
  if (args.length === 2 && ["-h", "--help"].includes(args[1]!)) {
    process.stdout.write(USAGE);
    return 0;
  }
  let input: ReturnType<typeof parseFlags<typeof SPEC>>;
  try { input = parseFlags(args.slice(1), SPEC); }
  catch { process.stderr.write(USAGE); return 2; }
  const days = input.values["older-than-days"];
  const limit = input.values["max-entries"];
  if (input.rest.length || days < 1 || days > 36_500 || limit < 1 || limit > MAX_MEDIA_ENTRY_LIMIT) {
    process.stderr.write(USAGE);
    return 2;
  }
  let root: string;
  try { root = parseConfig(readFileSync(configPath, "utf8")).media_dir; }
  catch { console.error("wx-bot media inspect: could not load the config"); return 1; }
  const report = inspectMedia(root, days, limit, nowMs);
  console.log(JSON.stringify(report));
  return report.complete ? 0 : 1;
}
