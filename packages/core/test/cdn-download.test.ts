import { expect, test } from "bun:test";
import { readBoundedBody } from "../src/bounded-body.ts";
import { IlinkClient } from "../src/client.ts";
import { portableCrypto } from "../src/crypto.ts";
import { MAX_MEDIA_BYTES } from "../src/types.ts";
import { scriptedFetch } from "./helpers.ts";

const session = {
  bot_token: "fake-token",
  ilink_bot_id: "bot",
  ilink_user_id: "owner",
  base_url: "https://bot.example.test",
};
const media = { full_url: "https://cdn.example.test/object" };
const key = new Uint8Array(16);

function source(chunks: number[][], rejectCancel = false) {
  let reads = 0;
  let cancelled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[reads++];
      if (chunk) controller.enqueue(Uint8Array.from(chunk));
      else controller.close();
    },
    cancel() {
      cancelled++;
      if (rejectCancel) throw new Error("cancel failed");
    },
  }, { highWaterMark: 0 });
  return { body, reads: () => reads, cancelled: () => cancelled };
}

test("bounded reader preserves exact-limit bytes and releases its lock", async () => {
  const stream = source([[1], [], [2, 3], [4]]);
  expect(await readBoundedBody(stream.body, 4)).toEqual(Uint8Array.of(1, 2, 3, 4));
  expect(stream.cancelled()).toBe(0);
  expect(stream.body.locked).toBe(false);
});

test("bounded reader stops at the first excess chunk and ignores cleanup errors", async () => {
  const stream = source([[1, 2, 3], [4, 5], [6]], true);
  expect(await readBoundedBody(stream.body, 4)).toBeUndefined();
  expect(stream.reads()).toBe(2);
  expect(stream.cancelled()).toBe(1);
  expect(stream.body.locked).toBe(false);
});

test("CDN download preserves valid bytes, including without Content-Length", async () => {
  const plain = Uint8Array.of(1, 2, 3, 4, 5);
  const encrypted = await portableCrypto.encryptAesEcb(plain, key);
  for (const headers of [undefined, { "content-length": "1" }]) {
    const stream = source([[...encrypted.subarray(0, 3)], [...encrypted.subarray(3)]]);
    const f = scriptedFetch([new Response(stream.body, { headers })]);
    const client = new IlinkClient(session, { fetch: f.fetch });
    expect(await client.downloadMedia(media, key)).toEqual(plain);
    expect(f.calls).toHaveLength(1);
    expect(stream.body.locked).toBe(false);
  }
});

test("CDN download rejects a declared oversized body without reading or retrying", async () => {
  const stream = source([[1]], true);
  const f = scriptedFetch([new Response(stream.body, { headers: { "content-length": String(MAX_MEDIA_BYTES + 1) } })]);
  const client = new IlinkClient(session, { fetch: f.fetch, downloadRetryDelaysMs: [0, 0] });
  await expect(client.downloadMedia(media, key)).rejects.toMatchObject({
    kind: "too_large",
    message: "media too large (>100 MB) (1 attempt)",
  });
  expect(f.calls).toHaveLength(1);
  expect(stream.reads()).toBe(0);
  expect(stream.cancelled()).toBe(1);
});

test("CDN download stops at the actual byte cap despite a small declared length", async () => {
  let pulls = 0;
  let cancelled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (++pulls === 1) controller.enqueue(new Uint8Array(MAX_MEDIA_BYTES + 1));
      else controller.close();
    },
    cancel() { cancelled++; },
  }, { highWaterMark: 0 });
  const f = scriptedFetch([new Response(body, { headers: { "content-length": "1" } })]);
  const client = new IlinkClient(session, { fetch: f.fetch, downloadRetryDelaysMs: [0, 0] });
  await expect(client.downloadMedia(media, key)).rejects.toMatchObject({
    kind: "too_large",
    message: "media too large (>100 MB) (1 attempt)",
  });
  expect(f.calls).toHaveLength(1);
  expect(pulls).toBe(1);
  expect(cancelled).toBe(1);
  expect(body.locked).toBe(false);
});

test("CDN download retries read errors but not crypto errors", async () => {
  const broken = () => new Response(new ReadableStream<Uint8Array>({
    pull(controller) { controller.error(new Error("interrupted body")); },
  }));
  const f = scriptedFetch([broken, broken, broken]);
  const client = new IlinkClient(session, { fetch: f.fetch, downloadRetryDelaysMs: [0, 0] });
  await expect(client.downloadMedia(media, key)).rejects.toThrow("interrupted body (3 attempts)");
  expect(f.calls).toHaveLength(3);

  const corrupt = scriptedFetch([new Response(Uint8Array.of(1))]);
  const one = new IlinkClient(session, { fetch: corrupt.fetch, downloadRetryDelaysMs: [0, 0] });
  await expect(one.downloadMedia(media, key)).rejects.toThrow();
  expect(corrupt.calls).toHaveLength(1);
});
