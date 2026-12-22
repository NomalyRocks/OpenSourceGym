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

/**
 * Event registrations this process left behind because the write outcome was
 * unknown, with the time the attempt ended. Startup clears all others.
 */
const abandonedEventWrites = new Map<string, number>();

/**
 * Matches accounts whose only event registrations, if any, are abandoned.
 * Listing the stale tokens, not the live ones, keeps a registration added
 * after this filter is built blocking.
 */
export const noActiveAccountEventWrite = () => {
  const cutoff = Date.now() - ACCOUNT_OPERATION_STALE_MS;
  const stale = [...abandonedEventWrites]
    .filter(([, endedAt]) => endedAt < cutoff)
    .map(([token]) => token);
  return {
    lifecycleEventWrites: { $not: { $elemMatch: { $nin: stale } } },
  };
};

/** Matches accounts without a registered mutation that could still write. */
export const noActiveAccountOperation = () => ({
  $or: [
    { lifecycleOperation: { $exists: false } },
    {
      lifecycleOperation: { $nin: [...liveOperations] },
      lifecycleOperationAt: {
        $lt: new Date(Date.now() - ACCOUNT_OPERATION_STALE_MS),
      },
    },
  ],
});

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
  const token = eventId.toHexString();
  abandonedEventWrites.delete(token);
  try {
    const result = await users.updateOne(
      { _id: id, erasureRequestId: { $exists: false } },
      { $addToSet: { lifecycleEventWrites: token } },
    );
    if (!result.matchedCount) throw new AccountUnavailableError();
  } catch (error) {
    if (!(error instanceof AccountUnavailableError))
      abandonedEventWrites.set(token, Date.now());
    throw error;
  }
  let retainRegistration = false;
  try {
    return await work();
  } catch (error) {
    retainRegistration = mongoWriteOutcomeUnknown(error);
    throw error;
  } finally {
    // Dropped again once the registration is removed.
    abandonedEventWrites.set(token, Date.now());
    if (!retainRegistration) {
      await users.updateOne(
        { _id: id },
        { $pull: { lifecycleEventWrites: token } },
      );
      abandonedEventWrites.delete(token);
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
        if (retainRegistration) {
          // A failed refresh must not replace the original error: an outer
          // mutation needs it to keep its own registration too.
          await users
            .updateOne(registration, {
              $set: { lifecycleOperationAt: new Date() },
            })
            .catch((error: unknown) => {
              console.error("account registration refresh failed:", error);
            });
        } else {
          await users.updateOne(registration, {
            $unset: { lifecycleOperation: "", lifecycleOperationAt: "" },
          });
        }
      }
    } finally {
      liveOperations.delete(token);
    }
  });
}
