/** Wait for incoming work, a retry timeout, or the alarm slice to end. */
export function waitForInbox(
  onAdd: (wake: () => void) => () => void,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(done, timeoutMs);
    const off = onAdd(done);
    signal.addEventListener("abort", done, { once: true });

    function done() {
      clearTimeout(timer);
      off();
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}
