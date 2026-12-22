import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { acquireLock, redis, releaseLock } from "./redis.js";

const EXTEND_LOCK_SCRIPT = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("pexpire", KEYS[1], ARGV[2])
end
return 0
`;

export class SubscriptionLockTimeoutError extends Error {
  constructor() {
    super("A subscription operation is being processed by another request.");
    this.name = "SubscriptionLockTimeoutError";
  }
}

class SubscriptionLockLostError extends SubscriptionLockTimeoutError {
  constructor() {
    super();
    this.message = "Subscription operation lock ownership was lost.";
    this.name = "SubscriptionLockLostError";
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export async function withRedisLock<T>(
  key: string,
  leaseMs: number,
  waitMs: number,
  work: (assertOwned: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const token = randomUUID();
  const deadline = Date.now() + waitMs;

  while (true) {
    if (await acquireLock(key, token, leaseMs)) break;

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw new SubscriptionLockTimeoutError();
    await delay(Math.min(50 + Math.floor(Math.random() * 50), remainingMs));
  }

  let lostError: SubscriptionLockLostError | null = null;
  const assertOwned = async (): Promise<void> => {
    if (lostError) throw lostError;
    try {
      const extended = await redis.eval(EXTEND_LOCK_SCRIPT, {
        keys: [key],
        arguments: [token, String(leaseMs)],
      });
      if (Number(extended) !== 1) {
        lostError = new SubscriptionLockLostError();
        throw lostError;
      }
    } catch (error) {
      if (error instanceof SubscriptionLockLostError) throw error;
      lostError = new SubscriptionLockLostError();
      throw lostError;
    }
  };

  const renewalController = new AbortController();
  const renewalIntervalMs = Math.max(1_000, Math.floor(leaseMs / 3));
  const renewal = (async () => {
    while (!renewalController.signal.aborted && !lostError) {
      try {
        await delay(renewalIntervalMs, undefined, {
          signal: renewalController.signal,
        });
      } catch (error) {
        if (isAbortError(error)) return;
        lostError = new SubscriptionLockLostError();
        return;
      }
      try {
        await assertOwned();
      } catch {
        return;
      }
    }
  })();

  try {
    await assertOwned();
    return await work(assertOwned);
  } finally {
    renewalController.abort();
    await renewal;
    await releaseLock(key, token).catch((error: unknown) => {
      // If Redis is unavailable, the lease clears the lock automatically; do
      // not obscure the underlying Mongo operation with a cleanup error.
      console.error("subscription lock release failed:", error);
    });
  }
}
