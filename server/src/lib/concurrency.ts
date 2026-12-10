/**
 * Runs `fn` over `items` with at most `limit` calls in flight, so background jobs that wait on
 * the network (DNS, TLS, provider APIs) do not take the sum of every call. Errors are the
 * caller's to handle inside `fn`; a rejection stops nothing else but is rethrown at the end.
 */
export async function forEachLimit<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<unknown>): Promise<void> {
  let next = 0;
  let failure: { err: unknown } | null = null;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++];
      try {
        await fn(item);
      } catch (err) {
        failure ??= { err };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  if (failure) throw (failure as { err: unknown }).err;
}
