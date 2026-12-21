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
  const result = await users.updateOne(
    { _id: id, erasureRequestId: { $exists: false } },
    { $addToSet: { lifecycleEventWrites: token } },
  );
  if (!result.matchedCount) throw new AccountUnavailableError();
  let retainRegistration = false;
  try {
    return await work();
  } catch (error) {
    retainRegistration = mongoWriteOutcomeUnknown(error);
    throw error;
  } finally {
    if (!retainRegistration) {
      await users.updateOne(
        { _id: id },
        { $pull: { lifecycleEventWrites: token } },
      );
    }
  }
}

/**
 * Register the mutation on the same document erasure must claim. Keep the
 * registration until all awaited writes settle, including external writes
 * and audits. Redis lease expiry alone cannot release this registration.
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
    const user = await users.findOneAndUpdate(
      {
        _id: targetId,
        erasureRequestId: { $exists: false },
        lifecycleOperation: { $exists: false },
      },
      { $set: { lifecycleOperation: token } },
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
      if (!retainRegistration) {
        await users.updateOne(
          { _id: targetId, lifecycleOperation: token },
          { $unset: { lifecycleOperation: "" } },
        );
      }
    }
  });
}
