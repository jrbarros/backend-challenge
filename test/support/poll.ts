// Polling instead of sleeping: wait for a condition, or hold a condition for a while.
type Maybe<T> = T | false | null | undefined;

// Resolves with the first value that is not false, null or undefined; a thrown error counts as "not yet".
export async function pollUntil<T>(
  fn: () => Promise<Maybe<T>> | Maybe<T>,
  opts: { timeoutMs: number; intervalMs?: number; description: string },
): Promise<T> {
  const deadline = Date.now() + opts.timeoutMs;
  let lastError: unknown;
  for (;;) {
    try {
      const value = await fn();
      if (value !== false && value !== null && value !== undefined)
        return value;
      lastError = undefined;
    } catch (error) {
      lastError = error;
    }
    const left = deadline - Date.now();
    if (left <= 0) {
      const why =
        lastError === undefined
          ? ""
          : ` (last error: ${lastError instanceof Error ? lastError.message : String(lastError)})`;
      throw new Error(
        `timed out after ${opts.timeoutMs} ms waiting for: ${opts.description}${why}`,
        { cause: lastError },
      );
    }
    await Bun.sleep(Math.min(opts.intervalMs ?? 50, left));
  }
}

// Runs fn now and every interval until durationMs has passed; fn throws when the condition breaks, and that error is the result.
export async function holdsFor(
  fn: () => Promise<void> | void,
  opts: { durationMs: number; intervalMs?: number },
): Promise<void> {
  const end = Date.now() + opts.durationMs;
  for (;;) {
    await fn();
    const left = end - Date.now();
    if (left <= 0) return;
    await Bun.sleep(Math.min(opts.intervalMs ?? 50, left));
  }
}
