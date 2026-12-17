import { afterEach, expect, test } from "bun:test";
import { IlinkClient } from "../src/client.ts";
import { encryptAes128Ecb, toHex } from "../src/crypto.ts";
import type { MediaSink, WxEvent } from "../src/events.ts";
import { Inbox } from "../src/inbox.ts";
import { Poller, type PollerStore, type PollHealth } from "../src/poller.ts";
import { ItemType, type GetUpdatesResponse } from "../src/types.ts";
import { memorySql, serve, until } from "./helpers.ts";

const stops: (() => void)[] = [];
afterEach(() => stops.splice(0).forEach((s) => s()));

/** Fake iLink that replays scripted getupdates bodies (raw JSON strings). */
function fakeIlink(bodies: string[]) {
  const requests: { headers: Headers; body: string }[] = [];
  let i = 0;
  const srv = serve(async (req) => {
    requests.push({ headers: req.headers, body: await req.text() });
    if (i < bodies.length) return new Response(bodies[i++]);
    await Bun.sleep(30);
    return Response.json({});
  });
  stops.push(srv.stop);
  return { url: srv.url, requests };
}

function memStore() {
  const s = { cursor: "", tokens: {} as Record<string, string>, expired: false };
  const store: PollerStore = {
    loadCursor: async () => s.cursor,
    saveCursor: async (c) => void (s.cursor = c),
    saveTokens: async (t) => void (s.tokens = { ...t }),
    markExpired: async () => void (s.expired = true),
  };
  return { s, store };
}

const memSink = (): MediaSink & { files: Map<string, Uint8Array> } => {
  const files = new Map<string, Uint8Array>();
  const sink = (async (m) => {
    const path = `/media/${m.binding}/${m.messageId}_${m.fileName}`;
    files.set(path, m.data);
    return { path };
  }) as MediaSink & { files: Map<string, Uint8Array> };
  sink.files = files;
  return sink;
};

function setup(bodies: string[], opts: Partial<{ allow: string[]; extra?: Record<string, unknown> }> = {}) {
  const il = fakeIlink(bodies);
  const client = new IlinkClient({ bot_token: "bot-secret", base_url: il.url, ilink_bot_id: "bot@im.bot", ilink_user_id: "wxid_owner" });
  const inbox = new Inbox(memorySql());
  const { s, store } = memStore();
  const sink = memSink();
  const health: PollHealth[] = [];
  const poller = new Poller({
    binding: "xiaox",
    client,
    store,
    inbox,
    media: sink,
    allow: new Set(opts.allow ?? ["wxid_owner"]),
    pollTimeoutMs: 200,
    retryDelayMs: 10,
    backoffDelayMs: 20,
    onHealth: (h) => health.push(h),
    ...opts.extra,
  } as ConstructorParameters<typeof Poller>[0]);
  const ctl = new AbortController();
  const done = poller.run(ctl.signal);
  const events = () =>
    inbox.claim(["xiaox"], 100, 3_600_000).map((e) => JSON.parse(new TextDecoder().decode(e.payload)) as WxEvent);
  return { il, client, inbox, s, sink, ctl, done, events, health };
}

test("queues allowed messages with media, skips strangers, saves cursor and tokens", async () => {
  const key = crypto.getRandomValues(new Uint8Array(16));
  const plain = new TextEncoder().encode("fake-jpeg-bytes");
  const cdn = serve(() => new Response(encryptAes128Ecb(plain, key)));
  stops.push(cdn.stop);
  const body = JSON.stringify({
    get_updates_buf: "cursor-42",
    msgs: [
      {
        message_id: 1001,
        from_user_id: "wxid_owner",
        to_user_id: "bot@im.bot",
        create_time_ms: 1760000000000,
        context_token: "ctx-owner",
        item_list: [
          { type: ItemType.Text, text_item: { text: "hello" } },
          { type: ItemType.Voice, voice_item: { media: {}, text: "transcribed speech" } },
          { type: ItemType.Image, image_item: { aeskey: toHex(key), media: { full_url: cdn.url, encrypt_type: 1 } } },
        ],
      },
      { message_id: 1002, from_user_id: "wxid_stranger", context_token: "ctx-x", item_list: [{ type: 1, text_item: { text: "nope" } }] },
    ],
  }).replace('"message_id":1001', '"message_id":7514704890273826440');
  const t = setup([body]);
  await until(() => t.s.cursor === "cursor-42", 3000, "cursor");
  t.ctl.abort();
  expect(await t.done).toBe("stopped");

  const evs = t.events();
  expect(evs.length).toBe(1);
  const e = evs[0]!;
  expect(e.event_id).toBe("xiaox:7514704890273826440");
  expect(e.message_id).toBe("7514704890273826440");
  expect(e.schema).toBe("wxbot.event.v1");
  expect([e.text, e.voice_text, e.create_time, e.has_context_token]).toEqual(["hello", "transcribed speech", 1760000000, true]);
  expect(e.media.length).toBe(1);
  expect(e.media[0]!.type).toBe("image");
  expect(new TextDecoder().decode(t.sink.files.get(e.media[0]!.path))).toBe("fake-jpeg-bytes");
  expect(Object.keys(e)).toEqual([
    "schema", "event_id", "binding", "kind", "message_id", "from_wxid", "to_bot_id", "create_time",
    "text", "voice_text", "media", "has_context_token", "reply_hint",
  ]);
  expect(t.s.tokens).toEqual({ "wxid_owner": "ctx-owner" });
  const h = t.il.requests[0]!.headers;
  expect([h.get("Authorization"), h.get("AuthorizationType")]).toEqual(["Bearer bot-secret", "ilink_bot_token"]);
});

test("business error keeps cursor; replay delivers once", async () => {
  const msg = { message_id: 11, from_user_id: "wxid_owner", item_list: [{ type: 1, text_item: { text: "x" } }] };
  const t = setup([
    JSON.stringify({ ret: -1, get_updates_buf: "bad", msgs: [msg] }),
    JSON.stringify({ get_updates_buf: "c1", msgs: [msg] }),
    JSON.stringify({ get_updates_buf: "c2", msgs: [msg] }),
  ]);
  await until(() => t.s.cursor === "c2", 3000, "cursor c2");
  t.ctl.abort();
  await t.done;
  expect(t.events().length).toBe(1);
  expect(JSON.parse(t.il.requests[1]!.body).get_updates_buf).toBe("");
  expect(JSON.parse(t.il.requests[2]!.body).get_updates_buf).toBe("c1");
  expect(t.health.slice(0, 3)).toEqual([{ ok: false, error: "getupdates ret=-1 errcode=0" }, { ok: true }, { ok: true }]);
});

test("transport errors are reported as unhealthy until a poll succeeds", async () => {
  const t = setup([]);
  await until(() => t.health.some((h) => h.ok), 3000, "first ok");
  t.ctl.abort();
  await t.done;
  const c = new IlinkClient({ bot_token: "x", base_url: "http://127.0.0.1:1", ilink_bot_id: "b", ilink_user_id: "u" });
  const health: PollHealth[] = [];
  const ctl = new AbortController();
  const p = new Poller({
    binding: "x", client: c, store: memStore().store, inbox: t.inbox, media: memSink(), allow: new Set(),
    pollTimeoutMs: 200, retryDelayMs: 10, backoffDelayMs: 10, onHealth: (h) => health.push(h),
  });
  const done = p.run(ctl.signal);
  await until(() => health.length >= 2, 3000, "two failures");
  ctl.abort();
  await done;
  expect(health.every((h) => !h.ok && h.error.length > 0)).toBe(true);
});

test("-14 marks expired and stops", async () => {
  const t = setup([JSON.stringify({ errcode: -14, get_updates_buf: "x" })]);
  expect(await t.done).toBe("expired");
  expect(t.s.expired).toBe(true);
  expect(t.s.cursor).toBe("");
});

test("queue failure keeps cursor", async () => {
  const t = setup([JSON.stringify({ get_updates_buf: "must-not-save", msgs: [{ message_id: 31, from_user_id: "wxid_owner" }] })]);
  (t.inbox as unknown as { add: () => never }).add = () => {
    throw new Error("disk full");
  };
  await Bun.sleep(300);
  t.ctl.abort();
  await t.done;
  expect(t.s.cursor).toBe("");
  expect(t.health[0]).toEqual({ ok: false, error: "queue message: disk full" });
});

test("a local getupdates timeout is unhealthy; a subsequent empty server response is healthy", async () => {
  const { store } = memStore();
  const inbox = new Inbox(memorySql());
  const health: PollHealth[] = [];
  let requests = 0;
  const client = new IlinkClient(
    { bot_token: "fake-token", base_url: "https://example.invalid", ilink_bot_id: "bot", ilink_user_id: "owner" },
    { fetch: async (_url, init) => {
      if (++requests === 1) {
        return new Promise<Response>((_resolve, reject) => {
          const s = init!.signal!;
          s.addEventListener("abort", () => reject(s.reason), { once: true });
        });
      }
      return Response.json({});
    } },
  );
  const ctl = new AbortController();
  const poller = new Poller({
    binding: "xiaox", client, store, inbox, media: memSink(), allow: new Set(["owner"]),
    pollTimeoutMs: -10_000, // Cancel immediately instead of waiting for the 10-second grace timer.
    retryDelayMs: 0,
    onHealth(h) {
      health.push(h);
      if (h.ok) ctl.abort();
    },
  });
  expect(await poller.run(ctl.signal)).toBe("stopped");
  expect(health).toEqual([{ ok: false, error: "poll timeout" }, { ok: true }]);
  expect(requests).toBe(2);
});

test("cursor read errors do not poll from an empty cursor", async () => {
  const { s, store } = memStore();
  s.cursor = "saved";
  let reads = 0;
  store.loadCursor = async () => {
    if (++reads === 1) throw new Error("temporary read failure");
    return s.cursor;
  };
  const t = setup([JSON.stringify({ get_updates_buf: "next" })], { extra: { store } });
  await until(() => s.cursor === "next", 3000, "cursor recovered");
  t.ctl.abort();
  expect(await t.done).toBe("stopped");
  expect(reads).toBe(2);
  expect(t.health.slice(0, 2)).toEqual([{ ok: false, error: "load cursor failed" }, { ok: true }]);
  expect(JSON.parse(t.il.requests[0]!.body).get_updates_buf).toBe("saved");
});

test("cursor save errors replay the old cursor without duplicate events or premature healthy status", async () => {
  const { s, store } = memStore();
  s.cursor = "saved";
  let writes = 0;
  store.saveCursor = async (cursor) => {
    if (++writes === 1) throw new Error("temporary write failure");
    s.cursor = cursor;
  };
  const msg = { message_id: 27, from_user_id: "wxid_owner", context_token: "ctx", item_list: [] };
  const batch = JSON.stringify({ get_updates_buf: "next", msgs: [msg] });
  const notifications: string[] = [];
  const t = setup([batch, batch], {
    extra: { store, onQueued: (ev: WxEvent) => { notifications.push(ev.event_id); } },
  });
  await until(() => s.cursor === "next", 3000, "cursor save recovered");
  t.ctl.abort();
  expect(await t.done).toBe("stopped");
  expect(writes).toBe(2);
  expect(t.il.requests.slice(0, 2).map(({ body }) => JSON.parse(body).get_updates_buf)).toEqual(["saved", "saved"]);
  expect(t.health.slice(0, 2)).toEqual([{ ok: false, error: "save cursor failed" }, { ok: true }]);
  expect(t.events().map((ev) => ev.event_id)).toEqual(["xiaox:27"]);
  expect(notifications).toEqual(["xiaox:27"]);
});

test("cursor replay skips acknowledged media, saves a changed token and accepts the next attachment", async () => {
  const key = new Uint8Array(16).fill(5);
  const plain = new TextEncoder().encode("offline-image-fixture");
  let downloads = 0;
  let mediaWrites = 0;
  const cdn = serve(() => {
    downloads++;
    return new Response(encryptAes128Ecb(plain, key));
  });
  stops.push(cdn.stop);
  const { s, store } = memStore();
  s.cursor = "saved";
  let cursorWrites = 0;
  store.saveCursor = async (cursor) => {
    if (++cursorWrites === 1) throw new Error("temporary write failure");
    s.cursor = cursor;
  };
  const msg = {
    message_id: "7514704890273826440",
    from_user_id: "wxid_owner",
    context_token: "first",
    item_list: [
      { type: ItemType.Image, image_item: { aeskey: toHex(key), media: { full_url: cdn.url } } },
    ],
  };
  const firstId = "xiaox:7514704890273826440";
  const secondId = "xiaox:7514704890273826441";
  const inbox = new Inbox(memorySql());
  const queued: string[] = [];
  const sink = memSink();
  const t = setup([
    JSON.stringify({ get_updates_buf: "next", msgs: [msg] }),
    JSON.stringify({
      get_updates_buf: "next",
      msgs: [{ ...msg, context_token: "changed" }, { ...msg, message_id: "7514704890273826441", context_token: "changed" }],
    }),
  ], {
    extra: {
      store,
      inbox,
      media: async (m: Parameters<MediaSink>[0]) => { mediaWrites++; return sink(m); },
      onQueued: (ev: WxEvent) => {
        queued.push(ev.event_id);
        if (ev.event_id === firstId) inbox.ack(["xiaox"], [firstId]);
      },
    },
  });
  try {
    await until(() => s.cursor === "next", 3000, "cursor replay committed");
    expect(cursorWrites).toBe(2);
    expect(t.il.requests.slice(0, 2).map(({ body }) => JSON.parse(body).get_updates_buf)).toEqual(["saved", "saved"]);
    expect(s.tokens).toEqual({ wxid_owner: "changed" });
    expect(t.client.contextTokens.get("wxid_owner")).toBe("changed");
    expect(downloads).toBe(2);
    expect(mediaWrites).toBe(2);
    expect(queued).toEqual([firstId, secondId]);
    const [pending] = inbox.claim(["xiaox"], 100, 60_000);
    expect(pending?.eventId).toBe(secondId);
    const ev = JSON.parse(new TextDecoder().decode(pending?.payload)) as WxEvent;
    expect(ev.media).toHaveLength(1);
    expect(sink.files.get(ev.media[0]!.path)).toEqual(plain);
  } finally {
    t.ctl.abort();
    expect(await t.done).toBe("stopped");
  }
});

test("token save errors do not expose uncommitted messages or tokens and leave the cursor unchanged", async () => {
  const { s, store } = memStore();
  s.cursor = "saved";
  let writes = 0;
  let retry!: () => void;
  const blocked = new Promise<void>((resolve) => { retry = resolve; });
  store.saveTokens = async (tokens) => {
    if (++writes === 1) throw new Error("temporary write failure");
    await blocked;
    s.tokens = { ...tokens };
  };
  const msg = { message_id: 28, from_user_id: "wxid_owner", context_token: "fresh", item_list: [] };
  const batch = JSON.stringify({ get_updates_buf: "next", msgs: [msg] });
  const t = setup([batch, batch], { extra: { store } });
  try {
    await until(() => writes === 2, 3000, "token save retried");
    expect(t.health).toEqual([{ ok: false, error: "queue message: save context tokens failed" }]);
    expect(t.client.contextTokens.has("wxid_owner")).toBe(false);
    expect(t.inbox.stats("xiaox").pending).toBe(0);
    expect(s.cursor).toBe("saved");
    expect(t.il.requests.slice(0, 2).map(({ body }) => JSON.parse(body).get_updates_buf)).toEqual(["saved", "saved"]);
    retry();
    await until(() => s.cursor === "next", 3000, "token save recovered");
    expect(s.tokens).toEqual({ wxid_owner: "fresh" });
    expect(t.client.contextTokens.get("wxid_owner")).toBe("fresh");
    expect(t.events().map((ev) => ev.event_id)).toEqual(["xiaox:28"]);
  } finally {
    retry();
    t.ctl.abort();
    await t.done;
  }
});

test("onQueued fires once for a new event and swallows callback errors", async () => {
  const msg = { message_id: 41, from_user_id: "wxid_owner", create_time_ms: 1760000000000, item_list: [{ type: 1, text_item: { text: "hi" } }] };
  const queued: WxEvent[] = [];
  const logs: [string, string][] = [];
  const il = fakeIlink([
    JSON.stringify({ get_updates_buf: "c1", msgs: [msg] }),
    JSON.stringify({ get_updates_buf: "c2", msgs: [msg] }),
  ]);
  const client = new IlinkClient({ bot_token: "bot-secret", base_url: il.url, ilink_bot_id: "bot@im.bot", ilink_user_id: "wxid_owner" });
  const inbox = new Inbox(memorySql());
  const { s, store } = memStore();
  const poller = new Poller({
    binding: "xiaox",
    client,
    store,
    inbox,
    media: memSink(),
    allow: new Set(["wxid_owner"]),
    pollTimeoutMs: 200,
    retryDelayMs: 10,
    backoffDelayMs: 20,
    log: (level, msg) => logs.push([level, msg]),
    onQueued: (ev) => {
      queued.push(ev);
      throw new Error("disk full");
    },
  });
  const ctl = new AbortController();
  const done = poller.run(ctl.signal);
  await until(() => s.cursor === "c2", 3000, "cursor c2");
  ctl.abort();
  await done;
  expect(queued.length).toBe(1);
  expect(queued[0]!.event_id).toBe("xiaox:41");
  expect(queued[0]!.kind).toBe("message");
  expect(logs.some(([level, msg]) => level === "warn" && msg.includes("onQueued") && msg.includes("disk full"))).toBe(true);
  const events = inbox.claim(["xiaox"], 100, 3_600_000).map((e) => JSON.parse(new TextDecoder().decode(e.payload)) as WxEvent);
  expect(events.length).toBe(1);
});

test("non-owner senders are not queued even if forwardUnallowed is true", async () => {
  const body = JSON.stringify({
    get_updates_buf: "c-drop",
    msgs: [
      {
        message_id: 77,
        from_user_id: "wxid_stranger",
        context_token: "ctx-x",
        item_list: [{ type: 1, text_item: { text: "nope" } }],
      },
    ],
  });
  const logs: [string, string][] = [];
  const t = setup([body], { extra: { forwardUnallowed: true, log: (level: string, msg: string) => logs.push([level, msg]) } });
  await until(() => t.s.cursor === "c-drop", 3000, "cursor");
  t.ctl.abort();
  await t.done;
  expect(t.events().length).toBe(0);
  expect(t.s.tokens).toEqual({});
  expect(logs.some(([, msg]) => msg.includes("unallowed sender wxid_stranger"))).toBe(true);
});

test("deadline stops before a poll that would overrun", async () => {
  const t = setup([]);
  t.ctl.abort();
  await t.done;
  const p = new Poller({
    binding: "x",
    client: t.client,
    store: memStore().store,
    inbox: t.inbox,
    media: memSink(),
    allow: new Set(),
    pollTimeoutMs: 200,
  });
  expect(await p.run(undefined, Date.now() + 5_000)).toBe("deadline");
});
