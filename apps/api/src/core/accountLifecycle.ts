import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  MongoNetworkError,
  MongoOperationTimeoutError,
  MongoWriteConcernError,
  ObjectId,
  type Db,
} from "mongodb";
import { db, userCollection, type UserDocument } from "./db.js";
import { SubscriptionLockTimeoutError, withRedisLock } from "./redisLock.js";

export class AccountUnavailableError extends Error {}

export const userLifecycleLockKey = (userId: string): string =>
  `og:lock:gate-lifecycle:${new ObjectId(userId).toHexString()}`;

export function withUserLifecycleLock<T>(
  userId: string,
  work: (assertOwned: () => Promise<void>) => Promise<T>,
): Promise<T> {
  return withRedisLock(userLifecycleLockKey(userId), 10_000, 1_000, work);
}

export const erasedUsersKey = "og:erased-users";

/**
 * An abandoned registration must not lock the member out of entry, payments
 * and sign-in forever. The clock starts when the writer exits, so this only
 * has to outlast a write whose outcome was unknown.
 */
export const ACCOUNT_OPERATION_STALE_MS = 5 * 60_000;

/** Writers running in this process: never stale, however long they take. */
const liveOperations = new Set<string>();
/** Local fence when Mongo cannot confirm a registration refresh or cleanup. */
const unconfirmedOperations = new Map<string, number>();

/**
 * Event registrations this process left behind because a write or cleanup
 * was not confirmed. Startup clears these along with prior registrations.
 */
const abandonedEventWrites = new Map<
  string,
  { owner: string; endedAt: number }
>();

function staleEventWriteTokens(owner?: string): string[] {
  const cutoff = Date.now() - ACCOUNT_OPERATION_STALE_MS;
  return [...abandonedEventWrites]
    .filter(
      ([, attempt]) =>
        attempt.endedAt < cutoff &&
        (owner === undefined || owner === attempt.owner),
    )
    .map(([token]) => token);
}

/**
 * Matches accounts whose only event registrations, if any, are abandoned.
 * A fresh attempt always registers a new token, so an earlier snapshot
 * cannot mistake it for a stale registration.
 */
export const noActiveAccountEventWrite = () => ({
  lifecycleEventWrites: {
    $not: { $elemMatch: { $nin: staleEventWriteTokens() } },
  },
});

/** Matches accounts without a registered mutation that could still write. */
export const noActiveAccountOperation = () => {
  const cutoff = Date.now() - ACCOUNT_OPERATION_STALE_MS;
  const blocking = [...liveOperations];
  for (const [token, endedAt] of unconfirmedOperations) {
    if (endedAt < cutoff) unconfirmedOperations.delete(token);
    else blocking.push(token);
  }
  return {
    $or: [
      { lifecycleOperation: { $exists: false } },
      {
        lifecycleOperation: { $nin: blocking },
        lifecycleOperationAt: { $lt: new Date(cutoff) },
      },
    ],
  };
};

/**
 * Drops registrations left by a previous process. Call at startup, before any
 * work is accepted: a deployment runs one API process, so none can be live.
 */
export async function clearAbandonedAccountOperations(
  database: Db = db,
): Promise<void> {
  await userCollection(database).updateMany(
    {
      $or: [
        { lifecycleOperation: { $exists: true } },
        { lifecycleEventWrites: { $exists: true } },
      ],
    },
    {
      $unset: {
        lifecycleOperation: "",
        lifecycleOperationAt: "",
        lifecycleEventWrites: "",
      },
    },
  );
}

interface AccountMutation {
  database: Db;
  user: UserDocument;
  active: boolean;
  assertOwned: () => Promise<void>;
}

const accountMutations = new AsyncLocalStorage<readonly AccountMutation[]>();

export function mongoWriteOutcomeUnknown(error: unknown): boolean {
  return (
    error instanceof MongoNetworkError ||
    error instanceof MongoOperationTimeoutError ||
    error instanceof MongoWriteConcernError
  );
}

/** Queue consumers can persist events alongside other work on the account. */
export async function withAccountEventWrite<T>(
  id: ObjectId,
  eventId: ObjectId,
  work: () => Promise<T>,
): Promise<T> {
  const users = userCollection();
  const owner = id.toHexString();
  // The queue keeps its stable event ID for deduplication. This registration,
  // in contrast, belongs to just one attempt and must never become live again.
  const token = eventId.toHexString() + ":" + randomUUID();
  const abandon = () => {
    abandonedEventWrites.set(token, { owner, endedAt: Date.now() });
  };
  try {
    const result = await users.updateOne(
      { _id: id, erasureRequestId: { $exists: false } },
      { $addToSet: { lifecycleEventWrites: token } },
    );
    if (!result.matchedCount) throw new AccountUnavailableError();
  } catch (error) {
    if (!(error instanceof AccountUnavailableError)) abandon();
    throw error;
  }
  let retainRegistration = false;
  try {
    return await work();
  } catch (error) {
    retainRegistration = mongoWriteOutcomeUnknown(error);
    throw error;
  } finally {
    if (retainRegistration) {
      abandon();
    } else {
      // A successful retry must not remove an earlier attempt whose outcome
      // is still uncertain. Clean up only its own token and expired attempts.
      const expired = staleEventWriteTokens(owner);
      try {
        await users.updateOne(
          { _id: id },
          { $pull: { lifecycleEventWrites: { $in: [token, ...expired] } } },
        );
        for (const stale of expired) abandonedEventWrites.delete(stale);
      } catch (error) {
        abandon();
        console.error("account event registration cleanup failed:", error);
      }
    }
  }
}

/**
 * Register the mutation on the same document erasure must claim. Keep the
 * registration until all awaited writes settle, including external writes
 * and audits. Redis lease expiry alone cannot release this registration; an
 * abandoned one goes stale after ACCOUNT_OPERATION_STALE_MS or at startup.
 */
export async function withAccountMutation<T>(
  id: string | ObjectId,
  work: (user: UserDocument, assertOwned: () => Promise<void>) => Promise<T>,
  database: Db = db,
): Promise<T> {
  const targetId = new ObjectId(id);
  const stack = accountMutations.getStore() ?? [];
  const existing = stack.find(
    (entry) =>
      entry.active &&
      entry.database === database &&
      entry.user._id.equals(targetId),
  );
  if (existing) return work(existing.user, existing.assertOwned);

  return withUserLifecycleLock(targetId.toHexString(), async (assertOwned) => {
    const users = userCollection(database);
    const token = randomUUID();
    const claim = noActiveAccountOperation();
    liveOperations.add(token);
    try {
      const user = await users.findOneAndUpdate(
        {
          _id: targetId,
          erasureRequestId: { $exists: false },
          ...claim,
        },
        {
          $set: { lifecycleOperation: token, lifecycleOperationAt: new Date() },
        },
      );
      if (!user) {
        const current = await users.findOne(
          { _id: targetId },
          { projection: { erasureRequestId: 1 } },
        );
        if (!current || current.erasureRequestId)
          throw new AccountUnavailableError();
        throw new SubscriptionLockTimeoutError();
      }
      const entry = { database, user, active: true, assertOwned };
      let retainRegistration = false;
      try {
        return await accountMutations.run([...stack, entry], () =>
          work(user, assertOwned),
        );
      } catch (error) {
        retainRegistration = mongoWriteOutcomeUnknown(error);
        throw error;
      } finally {
        entry.active = false;
        const registration = { _id: targetId, lifecycleOperation: token };
        try {
          if (retainRegistration) {
            await users.updateOne(registration, {
              $set: { lifecycleOperationAt: new Date() },
            });
          } else {
            await users.updateOne(registration, {
              $unset: { lifecycleOperation: "", lifecycleOperationAt: "" },
            });
          }
        } catch (error) {
          // The durable marker may still carry the start time. Fence it from
          // the end of the attempt even if Mongo cannot confirm a new time.
          // Preserve the work's success or error, including for outer guards.
          unconfirmedOperations.set(token, Date.now());
          console.error(
            retainRegistration
              ? "account registration refresh failed:"
              : "account registration cleanup failed:",
            error,
          );
        }
      }
    } finally {
      liveOperations.delete(token);
    }
  });
}
