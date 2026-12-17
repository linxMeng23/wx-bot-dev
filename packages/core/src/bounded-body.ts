/** Read up to a byte limit; undefined means the actual body exceeded it. */
export async function readBoundedBody(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<Uint8Array | undefined> {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  let buffer = new Uint8Array(0);
  let size = 0;
  let complete = false;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) {
        complete = true;
        return buffer.subarray(0, size);
      }
      const chunk = next.value;
      if (chunk.byteLength > maxBytes - size) return undefined;
      const needed = size + chunk.byteLength;
      if (needed > buffer.length) {
        const grown = new Uint8Array(Math.min(maxBytes, Math.max(needed, buffer.length * 2)));
        grown.set(buffer.subarray(0, size));
        buffer = grown;
      }
      buffer.set(chunk, size);
      size = needed;
    }
  } finally {
    // A cancellation failure must not turn a permanent size rejection into a retry.
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
