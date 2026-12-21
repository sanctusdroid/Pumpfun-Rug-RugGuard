export type RpcRetryOptions = {
  attempts?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (milliseconds: number) => Promise<void>;
};

export async function retryRpcResult<T>(
  read: () => Promise<T | null>,
  options: RpcRetryOptions = {}
): Promise<T | null> {
  const attempts = options.attempts ?? 12;
  const initialDelayMs = options.initialDelayMs ?? 500;
  const maxDelayMs = options.maxDelayMs ?? 4_000;
  const sleep = options.sleep ?? ((milliseconds: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const result = await read();
    if (result !== null) return result;
    if (attempt < attempts - 1) {
      const delay = Math.min(initialDelayMs * 2 ** attempt, maxDelayMs);
      await sleep(delay);
    }
  }
  return null;
}
