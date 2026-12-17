import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { waitForInbox } from "../src/wait-for-inbox.ts";

function inbox() {
  const listeners = new Set<() => void>();
  return {
    listeners,
    onAdd(wake: () => void) {
      listeners.add(wake);
      return () => { listeners.delete(wake); };
    },
    enqueue() {
      for (const wake of listeners) wake();
    },
  };
}

test("idle retries do not accumulate abort or work listeners", async () => {
  const queue = inbox();
  const { signal } = new AbortController();
  for (let i = 0; i < 20; i++) {
    await waitForInbox(queue.onAdd, signal, 0);
    assert.equal(getEventListeners(signal, "abort").length, 0);
    assert.equal(queue.listeners.size, 0);
  }
});

test("queued work wakes immediately and cleans up both listeners", async () => {
  const queue = inbox();
  const { signal } = new AbortController();
  for (let i = 0; i < 1000; i++) {
    const pending = waitForInbox(queue.onAdd, signal, 60_000);
    assert.equal(getEventListeners(signal, "abort").length, 1);
    queue.enqueue();
    await pending;
    assert.equal(getEventListeners(signal, "abort").length, 0);
    assert.equal(queue.listeners.size, 0);
  }
});

test("abort wakes a waiter and an already-aborted signal does not subscribe", async () => {
  const queue = inbox();
  const controller = new AbortController();
  const pending = waitForInbox(queue.onAdd, controller.signal, 60_000);
  controller.abort();
  await pending;
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  assert.equal(queue.listeners.size, 0);

  await waitForInbox(() => assert.fail("should not subscribe"), controller.signal, 60_000);
});
