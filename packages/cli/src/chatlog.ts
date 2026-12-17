import { chmodSync, closeSync, constants, existsSync, fstatSync, fsyncSync, openSync, readSync, readdirSync, rmSync, statSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import type { SendRequest, WxEvent } from "@wx-bot/core";
import type { Config } from "./config.ts";
import { mkdir0700 } from "./fsutil.ts";
import { log } from "./log.ts";

export interface ChatlogMedia {
  type: "image" | "voice" | "file" | "video";
  path?: string;
  file_name: string;
}

export interface ChatlogRecord {
  ts: number;
  dir: "in" | "out";
  binding: string;
  wxid: string;
  event_id?: string;
  by?: "agent" | "wx-bot";
  text?: string;
  voice_text?: string;
  media?: ChatlogMedia[];
  caption?: string;
}

/** Local calendar date YYYY-MM-DD for a unix-ms timestamp. */
export function localDay(tsMs: number): string {
  const d = new Date(tsMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function chatlogPath(cfg: Config, binding: string, tsMs: number): string {
  return join(cfg.state_dir, "chatlog", binding, `${localDay(tsMs)}.jsonl`);
}

export function addLocalDays(ymd: string, n: number): string {
  const [ys, ms, ds] = ymd.split("-");
  return localDay(new Date(Number(ys), Number(ms) - 1, Number(ds) + n).getTime());
}

export function chatlogRoot(cfg: Config): string {
  return join(cfg.state_dir, "chatlog");
}

/** Local calendar dates whose files can overlap [fromMs, toMs]. */
export function localDaysOverlapping(fromMs: number, toMs: number): string[] {
  if (toMs < fromMs) return [];
  const days: string[] = [];
  let d = localDay(fromMs);
  const end = localDay(toMs);
  while (d <= end) {
    days.push(d);
    d = addLocalDays(d, 1);
  }
  return days;
}

function listBindingDirs(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((n) => {
      try {
        return statSync(join(root, n)).isDirectory();
      } catch {
        return false;
      }
    })
    .sort();
}

/** True if any JSONL file exists under the chatlog directory. */
export function hasChatlogFiles(cfg: Config): boolean {
  const root = chatlogRoot(cfg);
  if (!existsSync(root)) return false;
  for (const name of listBindingDirs(root)) {
    try {
      for (const f of readdirSync(join(root, name))) {
        if (f.endsWith(".jsonl")) return true;
      }
    } catch {}
  }
  return false;
}

export const MAX_CHATLOG_LINE_BYTES = 1024 * 1024;
const CHATLOG_READ_BYTES = 64 * 1024;

function parseChatlogLine(line: Buffer): ChatlogRecord | undefined {
  const text = line.toString("utf8").trim();
  if (!text) return;
  try {
    const rec = JSON.parse(text) as ChatlogRecord;
    return rec && typeof rec === "object" && !Array.isArray(rec) ? rec : undefined;
  } catch {
    // A malformed line (including an incomplete tail) is not a record.
  }
}

/** Read a fixed file snapshot in chunks, skipping overlong lines up to LF. */
function* readChatlogFile(path: string, chunk: Buffer): Generator<ChatlogRecord> {
  let fd: number;
  try {
    // Opening a non-regular path such as a named pipe must not wait forever.
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    return;
  }

  let longLine: Buffer | undefined;
  let used = 0;
  let dropping = false;
  try {
    const file = fstatSync(fd);
    if (!file.isFile()) return;
    let remaining = file.size;
    while (remaining > 0) {
      const n = readSync(fd, chunk, 0, Math.min(chunk.length, remaining), null);
      if (n === 0) break;
      remaining -= n;
      let from = 0;
      while (from < n) {
        const lf = chunk.indexOf(0x0a, from);
        const ended = lf !== -1 && lf < n;
        const to = ended ? lf : n;
        const size = to - from;
        if (!dropping) {
          if (used + size > MAX_CHATLOG_LINE_BYTES) {
            dropping = true;
            used = 0;
          } else if (ended && used === 0) {
            const rec = parseChatlogLine(chunk.subarray(from, to));
            if (rec) yield rec;
          } else {
            longLine ??= Buffer.allocUnsafe(MAX_CHATLOG_LINE_BYTES);
            chunk.copy(longLine, used, from, to);
            used += size;
            if (ended) {
              const rec = parseChatlogLine(longLine.subarray(0, used));
              if (rec) yield rec;
            }
          }
        }
        if (ended) {
          used = 0;
          dropping = false;
        }
        from = ended ? to + 1 : n;
      }
    }
    // A complete JSON record without a trailing LF is still a valid input.
    if (!dropping && used > 0) {
      const rec = parseChatlogLine(longLine!.subarray(0, used));
      if (rec) yield rec;
    }
  } catch {
    // A rotated, deleted or unreadable file must not hide other files.
  } finally {
    closeSync(fd);
  }
}

export interface ChatlogQuery {
  sinceMs: number;
  untilMs: number;
  binding?: string;
  with?: string;
  limit: number;
}

interface RankedRecord {
  record: ChatlogRecord;
  order: number;
}

function compareRecords(a: RankedRecord, b: RankedRecord): number {
  return (a.record.ts - b.record.ts) || (a.order - b.order);
}

/** Retain only the latest k entries in a min-heap, using scan order for ties. */
function retainLatest(heap: RankedRecord[], entry: RankedRecord, k: number): void {
  if (heap.length < k) {
    let i = heap.length;
    heap.push(entry);
    while (i > 0) {
      const parent = (i - 1) >>> 1;
      if (compareRecords(heap[parent]!, entry) <= 0) break;
      heap[i] = heap[parent]!;
      i = parent;
    }
    heap[i] = entry;
  } else if (compareRecords(entry, heap[0]!) > 0) {
    let i = 0;
    while (i * 2 + 1 < heap.length) {
      let child = i * 2 + 1;
      if (child + 1 < heap.length && compareRecords(heap[child + 1]!, heap[child]!) < 0) child += 1;
      if (compareRecords(entry, heap[child]!) <= 0) break;
      heap[i] = heap[child]!;
      i = child;
    }
    heap[i] = entry;
  }
}

/** Merge recent records in the window, oldest first. File order breaks ties. */
export function queryChatlog(cfg: Config, q: ChatlogQuery): ChatlogRecord[] {
  if (q.limit <= 0 || !Number.isSafeInteger(q.limit) || q.untilMs < q.sinceMs ||
      !Number.isFinite(new Date(q.sinceMs).getTime()) || !Number.isFinite(new Date(q.untilMs).getTime())) return [];
  const from = localDay(q.sinceMs);
  const to = localDay(q.untilMs);
  const root = chatlogRoot(cfg);
  const bindings = q.binding ? [q.binding] : listBindingDirs(root);
  const chunk = Buffer.allocUnsafe(CHATLOG_READ_BYTES);
  const heap: RankedRecord[] = [];
  let order = 0;
  for (const binding of bindings) {
    const dir = join(root, binding);
    let files: string[];
    try {
      files = readdirSync(dir).sort();
    } catch {
      continue;
    }
    // Enumerate existing date files rather than allocating every day in a
    // potentially sparse or very long requested interval.
    for (const file of files) {
      const day = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(file)?.[1];
      if (!day || day < from || day > to) continue;
      for (const record of readChatlogFile(join(dir, file), chunk)) {
        if (!Number.isFinite(record.ts) || record.ts < q.sinceMs || record.ts > q.untilMs) continue;
        if (q.with && record.wxid !== q.with) continue;
        retainLatest(heap, { record, order: order++ }, q.limit);
      }
    }
  }
  return heap.sort(compareRecords).map(({ record }) => record);
}

function encodeMedia(m: ChatlogMedia): Record<string, unknown> {
  const item: Record<string, unknown> = { type: m.type };
  if (m.path) item.path = m.path;
  item.file_name = m.file_name;
  return item;
}

/** Fixed key order; omit absent fields. */
export function encodeChatlog(rec: ChatlogRecord): string {
  const line: Record<string, unknown> = { ts: rec.ts, dir: rec.dir, binding: rec.binding, wxid: rec.wxid };
  if (rec.event_id) line.event_id = rec.event_id;
  if (rec.by) line.by = rec.by;
  if (rec.text) line.text = rec.text;
  if (rec.voice_text) line.voice_text = rec.voice_text;
  if (rec.media?.length) line.media = rec.media.map(encodeMedia);
  if (rec.caption) line.caption = rec.caption;
  return JSON.stringify(line) + "\n";
}

export function fromInbound(ev: WxEvent, nowMs = Date.now()): ChatlogRecord {
  const rec: ChatlogRecord = {
    ts: ev.create_time > 0 ? ev.create_time * 1000 : nowMs,
    dir: "in",
    binding: ev.binding,
    wxid: ev.from_wxid,
    event_id: ev.event_id,
  };
  if (ev.text) rec.text = ev.text;
  if (ev.voice_text) rec.voice_text = ev.voice_text;
  if (ev.media.length) {
    rec.media = ev.media.map((m) => {
      const item: ChatlogMedia = { type: m.type, file_name: m.file_name };
      if (m.path) item.path = m.path;
      return item;
    });
  }
  return rec;
}

export function fromOutbound(req: SendRequest, by: "agent" | "wx-bot", nowMs = Date.now()): ChatlogRecord {
  const rec: ChatlogRecord = { ts: nowMs, dir: "out", binding: req.binding, wxid: req.to, by };
  if (req.text) rec.text = req.text;
  if (req.media) {
    const item: ChatlogMedia = { type: req.media.kind, file_name: req.media.fileName };
    if (req.media.path) item.path = resolve(req.media.path);
    rec.media = [item];
  }
  if (req.caption) rec.caption = req.caption;
  return rec;
}

/**
 * Append one JSONL line. No-op when chatlog_days is 0. Throws on write
 * failure; callers must not let that fail send/receive.
 */
export function appendChatlog(cfg: Config, binding: string, rec: ChatlogRecord): void {
  if (cfg.chatlog_days <= 0) return;
  const path = chatlogPath(cfg, binding, rec.ts);
  mkdir0700(join(cfg.state_dir, "chatlog"));
  mkdir0700(join(cfg.state_dir, "chatlog", binding));
  const line = encodeChatlog(rec);
  const fd = openSync(path, constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY, 0o600);
  try {
    writeSync(fd, line);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(path, 0o600);
}

/** Log a warning instead of throwing, so send/receive still succeed. */
export function recordChatlog(cfg: Config, binding: string, rec: ChatlogRecord): void {
  try {
    appendChatlog(cfg, binding, rec);
  } catch (err) {
    log("warn", "chatlog", { err: (err as Error).message });
  }
}

export function recordInbound(cfg: Config, ev: WxEvent): void {
  if (ev.kind !== "message") return;
  recordChatlog(cfg, ev.binding, fromInbound(ev));
}

export function recordOutbound(cfg: Config, req: SendRequest, by: "agent" | "wx-bot" = "agent"): void {
  recordChatlog(cfg, req.binding, fromOutbound(req, by));
}

/**
 * Delete per-binding JSONL files older than chatlog_days (local dates).
 * chatlog_days 0 leaves history in place.
 */
export function pruneChatlog(cfg: Config, nowMs = Date.now()): void {
  if (cfg.chatlog_days <= 0) return;
  const root = join(cfg.state_dir, "chatlog");
  if (!existsSync(root)) return;
  const cutoff = addLocalDays(localDay(nowMs), -cfg.chatlog_days);
  for (const name of readdirSync(root)) {
    const dir = join(root, name);
    if (!statSync(dir).isDirectory()) continue;
    for (const f of readdirSync(dir)) {
      const m = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f);
      if (!m || m[1]! >= cutoff) continue;
      rmSync(join(dir, f));
    }
  }
}
