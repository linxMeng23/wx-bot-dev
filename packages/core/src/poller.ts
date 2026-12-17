import type { IlinkClient } from "./client.ts";
import { buildEvent, encodeEvent, messageEventId, type MediaSink, type WxEvent } from "./events.ts";
import type { Inbox } from "./inbox.ts";
import { ERR_CODE_EXPIRED, ItemType, type IncomingMessage } from "./types.ts";

/** Per-binding persisted state the poller needs. */
export interface PollerStore {
  /** Return an empty string only when no cursor exists; reject read failures. */
  loadCursor(): Promise<string>;
  saveCursor(cursor: string): Promise<void>;
  saveTokens(tokens: Record<string, string>): Promise<void>;
  markExpired(): Promise<void>;
}

export interface PollerOptions {
  binding: string;
  client: IlinkClient;
  store: PollerStore;
  inbox: Inbox;
  media: MediaSink;
  /** wxids allowed to talk to the bot (the scanned login user). */
  allow: Set<string>;
  log?: (level: "info" | "warn" | "error", msg: string) => void;
  /** Reports completed poll rounds and failures (including checkpoint I/O). */
  onHealth?: (h: PollHealth) => void;
  /** Called after a new event is queued (duplicates skipped). Errors are logged, not thrown. */
  onQueued?: (ev: WxEvent) => void | Promise<void>;
  pollTimeoutMs?: number;
  retryDelayMs?: number;
  backoffDelayMs?: number;
  maxFailures?: number;
}

export type PollHealth = { ok: true } | { ok: false; error: string };

export type PollerExit = "stopped" | "expired" | "deadline";

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });

/**
 * Long-polls getupdates and queues each message in the inbox. The cursor
 * advances only after the whole batch is queued and the checkpoint is saved.
 * A failed checkpoint can replay the batch (the inbox ignores duplicate event ids).
 */
export class Poller {
  private readonly o: Required<Omit<PollerOptions, "log" | "onHealth" | "onQueued">> &
    Pick<PollerOptions, "log" | "onHealth" | "onQueued">;

  constructor(opts: PollerOptions) {
    this.o = {
      pollTimeoutMs: 35_000,
      retryDelayMs: 2_000,
      backoffDelayMs: 30_000,
      maxFailures: 3,
      ...opts,
    };
  }

  private log(level: "info" | "warn" | "error", msg: string) {
    this.o.log?.(level, msg);
  }

  private health(h: PollHealth) {
    try {
      this.o.onHealth?.(h);
    } catch (err) {
      this.log("warn", `health callback: ${(err as Error).message}`);
    }
  }

  /**
   * Poll until signal aborts, the session expires, or (if given) the next
   * long-poll could run past deadlineMs.
   */
  async run(signal?: AbortSignal, deadlineMs?: number): Promise<PollerExit> {
    const o = this.o;
    let cursor: string | undefined;
    let pollTimeout = o.pollTimeoutMs;
    let failures = 0;

    const pause = async () => {
      failures++;
      await sleep(failures >= o.maxFailures ? o.backoffDelayMs : o.retryDelayMs, signal);
    };

    for (;;) {
      if (signal?.aborted) return "stopped";
      if (deadlineMs !== undefined && Date.now() + pollTimeout + 10_000 > deadlineMs) return "deadline";

      if (cursor === undefined) {
        try {
          cursor = await o.store.loadCursor();
        } catch {
          this.log("error", "load cursor failed; polling paused");
          this.health({ ok: false, error: "load cursor failed" });
          await pause();
          continue;
        }
      }

      let resp;
      try {
        resp = await o.client.getUpdates(cursor, pollTimeout, signal);
      } catch (err) {
        if (signal?.aborted) return "stopped";
        this.log("warn", `getupdates error (failures ${failures + 1}): ${(err as Error).message}`);
        this.health({ ok: false, error: (err as Error).message });
        await pause();
        continue;
      }

      if (resp.errcode === ERR_CODE_EXPIRED || resp.ret === ERR_CODE_EXPIRED) {
        this.log("error", `binding ${o.binding} session expired: run \`wx-bot login ${o.binding}\``);
        await o.store.markExpired();
        return "expired";
      }
      // Business error: keep cursor and messages untouched, retry like a transport error.
      if (resp.ret || resp.errcode) {
        this.log("warn", `getupdates business error ret=${resp.ret ?? 0} errcode=${resp.errcode ?? 0}; cursor unchanged`);
        this.health({ ok: false, error: `getupdates ret=${resp.ret ?? 0} errcode=${resp.errcode ?? 0}` });
        await pause();
        continue;
      }
      if (resp.longpolling_timeout_ms && resp.longpolling_timeout_ms > 0) pollTimeout = resp.longpolling_timeout_ms;

      let queued = true;
      for (const msg of resp.msgs ?? []) {
        try {
          await this.handle(msg);
        } catch (err) {
          this.log("error", `queue message ${msg.message_id} failed; cursor unchanged: ${(err as Error).message}`);
          this.health({ ok: false, error: `queue message: ${(err as Error).message}` });
          queued = false;
          break;
        }
      }
      if (!queued) {
        await pause();
        continue;
      }
      if (resp.get_updates_buf && resp.get_updates_buf !== cursor) {
        try {
          await o.store.saveCursor(resp.get_updates_buf);
        } catch {
          this.log("error", "save cursor failed; cursor unchanged");
          this.health({ ok: false, error: "save cursor failed" });
          await pause();
          continue;
        }
        cursor = resp.get_updates_buf;
      }
      failures = 0;
      this.health({ ok: true });
    }
  }

  /** Save any new reply context before releasing the message to consumers. */
  private async handle(msg: IncomingMessage): Promise<void> {
    const o = this.o;
    const wxid = msg.from_user_id;
    if (!o.allow.has(wxid)) {
      this.log("info", `unallowed sender ${wxid}`);
      return;
    }
    if (msg.context_token && o.client.contextTokens.get(wxid) !== msg.context_token) {
      try {
        await o.store.saveTokens({ ...o.client.tokens(), [wxid]: msg.context_token });
      } catch {
        throw new Error("save context tokens failed");
      }
      o.client.contextTokens.set(wxid, msg.context_token);
    }
    // Check for an already-queued attachment before doing external media work.
    // The unique insert remains authoritative if an event arrives after this check.
    const hasAttachment = Array.isArray(msg.item_list) && msg.item_list.some((item) =>
      (item.type === ItemType.Image && !!item.image_item) ||
      (item.type === ItemType.Voice && !!item.voice_item && !item.voice_item.text) ||
      (item.type === ItemType.File && !!item.file_item) ||
      (item.type === ItemType.Video && !!item.video_item)
    );
    if (hasAttachment && o.inbox.hasEvent(messageEventId(o.binding, String(msg.message_id)))) return;
    const ev = await buildEvent(o.binding, msg, o.client, o.media, (m) => this.log("warn", m));
    if (!o.inbox.add(o.binding, ev.event_id, encodeEvent(ev))) return;
    try {
      await o.onQueued?.(ev);
    } catch (err) {
      this.log("warn", `onQueued: ${(err as Error).message}`);
    }
  }
}
