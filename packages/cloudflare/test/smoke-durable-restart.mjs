import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

process.env.WRANGLER_SEND_METRICS = "false";
const dir = await mkdtemp(join(tmpdir(), "wx-cf-restart-"));
process.env.XDG_CONFIG_HOME = join(dir, "config");
const { unstable_dev } = await import("wrangler");
const src = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const config = fileURLToPath(new URL("../wrangler.jsonc", import.meta.url));
const token = "local-smoke-token";
const polls = [];
const cursor = "persisted-smoke-cursor";
const event = {
  message_id: 17,
  create_time_ms: 1760000000000,
  from_user_id: "wxid_smoke",
  context_token: "local-fake-context",
  item_list: [{ type: 1, text_item: { text: "mock message" } }],
};
let expired = false;
const stub = createServer(async (req, res) => {
  if (!req.url?.endsWith("/getupdates")) {
    res.writeHead(404).end();
    return;
  }
  let body = "";
  for await (const chunk of req) body += chunk;
  polls.push(JSON.parse(body).get_updates_buf);
  await sleep(60);
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(
    expired ? { ret: -14 } : { ret: 0, get_updates_buf: cursor, msgs: [event] },
  ));
});
let worker;
async function start() {
  worker = await unstable_dev(src, {
    config, envFiles: [], local: true, ip: "127.0.0.1", port: 0,
    persist: true, persistTo: dir, vars: { API_TOKEN: token },
    experimental: { forceLocal: true, disableDevRegistry: true },
  });
}
async function call(path, method = "GET", body) {
  const res = await worker.fetch("/b/smoke" + path, {
    method,
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  assert.ok(res.ok, path + " returned HTTP " + res.status + ": " + (res.ok ? "" : await res.text()));
  return res.json();
}
async function eventually(predicate, description) {
  const deadline = Date.now() + 20000;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error("timed out waiting for " + description);
    await sleep(100);
  }
}
try {
  stub.listen(0, "127.0.0.1");
  await once(stub, "listening");
  await start();
  await call("/session", "PUT", { session: {
    bot_token: "synthetic-bot", base_url: "http://127.0.0.1:" + stub.address().port,
    ilink_user_id: "wxid_smoke", ilink_bot_id: "local-bot", created_at: "2000-01-01T00:00:00Z",
  } });
  const status = async () => (await call("/v1/status")).bindings[0];
  await eventually(async () => (await status()).inbox?.pending === 1 && polls.includes(cursor), "one persisted event and cursor");
  await worker.stop();
  worker = undefined;
  const after = polls.length;
  await start();
  const reopened = await status();
  assert.equal(reopened.logged_in, true);
  assert.equal(reopened.cursor_set, true);
  assert.equal(reopened.inbox.pending, 1);
  await eventually(() => polls.slice(after).includes(cursor), "automatic poll with the persisted cursor");
  expired = true;
  await eventually(async () => (await status()).expired, "synthetic session expiry");
  const got = await call("/v1/events");
  assert.equal(got.events.length, 1);
  assert.equal(got.events[0].text, "mock message");
  assert.equal((await call("/v1/events/ack", "POST", { event_ids: [got.events[0].event_id] })).acked, 1);
  assert.equal((await call("/v1/events")).events.length, 0);
  console.log("PASS: local Cloudflare Durable Object restarts with persisted session, cursor and inbox; resumes alarms and keeps one item for ACK");
} finally {
  try {
    if (worker) await worker.stop();
  } finally {
    stub.closeAllConnections();
    stub.close();
    await rm(dir, { recursive: true, force: true });
  }
}
