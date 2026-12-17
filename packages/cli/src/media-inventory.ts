import { lstatSync, opendirSync, type BigIntStats, type Dir } from "node:fs";
import { join } from "node:path";

type Stat = Pick<BigIntStats, "dev" | "size" | "mtimeMs" | "isDirectory" | "isFile" | "isSymbolicLink">;
type Directory = Pick<Dir, "readSync" | "closeSync">;
interface InventoryFS {
  stat(path: string): Stat;
  open(path: string): Directory;
}
const disk: InventoryFS = {
  stat: (path) => lstatSync(path, { bigint: true }),
  open: (path) => opendirSync(path),
};

export const DEFAULT_MEDIA_ENTRY_LIMIT = 100_000;
export const MAX_MEDIA_ENTRY_LIMIT = 1_000_000;

function aggregate() {
  return { files: 0, bytes: 0n };
}

/**
 * A metadata-only, non-atomic inventory of this sink's binding/date/file layout.
 * Counts logical bytes per filename, not allocated blocks or reclaimable space.
 * Never reads file contents or queries the inbox/history. Best-effort only while
 * a directory is changing; do not use this report to authorize deletions.
 */
export function inspectMedia(
  root: string,
  olderThanDays: number,
  maxEntries: number,
  nowMs = Date.now(),
  fs: InventoryFS = disk,
) {
  if (!Number.isInteger(olderThanDays) || olderThanDays < 1 || olderThanDays > 36_500
      || !Number.isInteger(maxEntries) || maxEntries < 1 || maxEntries > MAX_MEDIA_ENTRY_LIMIT) {
    throw new RangeError("invalid media inventory limits");
  }
  const cutoffMs = BigInt(Math.trunc(nowMs) - olderThanDays * 86_400_000);
  const older = aggregate();
  const newer = aggregate();
  const skipped = { symlinks: 0, different_device: 0, outside_layout: 0 };
  let entries = 0;
  let errors = 0;
  let truncated = false;
  let rootStatus: "present" | "missing" | "unavailable" = "present";
  let rootStat: Stat | undefined;
  try {
    rootStat = fs.stat(root);
    if (!rootStat.isDirectory()) {
      if (rootStat.isSymbolicLink()) skipped.symlinks++;
      rootStatus = "unavailable";
      errors++;
      rootStat = undefined;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") rootStatus = "missing";
    else { rootStatus = "unavailable"; errors++; }
  }

  function walk(path: string, depth: number, device: bigint): void {
    let dir: Directory | undefined;
    try {
      dir = fs.open(path);
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
        if (entries === maxEntries) {
          truncated = true;
          return;
        }
        entries++;
        const child = join(path, entry.name);
        try {
          const stat = fs.stat(child);
          if (stat.isSymbolicLink()) { skipped.symlinks++; continue; }
          if (stat.dev !== device) { skipped.different_device++; continue; }
          const expectedDir = depth === 0 ? /^[a-z0-9_-]{1,32}$/.test(entry.name)
            : /^[0-9]{8}$/.test(entry.name);
          if (depth < 2 && expectedDir && stat.isDirectory()) {
            walk(child, depth + 1, device);
            if (truncated) return;
          } else if (depth === 2 && stat.isFile()) {
            const bucket = stat.mtimeMs < cutoffMs ? older : newer;
            bucket.files++;
            bucket.bytes += stat.size;
          } else {
            skipped.outside_layout++;
          }
        } catch {
          errors++;
        }
      }
    } catch {
      errors++;
    } finally {
      try { dir?.closeSync(); } catch { errors++; }
    }
  }

  if (rootStat) walk(root, 0, rootStat.dev);
  return {
    read_only: true,
    root_status: rootStatus,
    complete: errors === 0 && skipped.different_device === 0 && !truncated,
    older_than_days: olderThanDays,
    entries_inspected: entries,
    entry_limit: maxEntries,
    truncated,
    metadata_errors: errors,
    skipped,
    total: { files: older.files + newer.files, logical_bytes: (older.bytes + newer.bytes).toString() },
    older: { files: older.files, logical_bytes: older.bytes.toString() },
    newer: { files: newer.files, logical_bytes: newer.bytes.toString() },
  };
}
