import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Collection, MongoNetworkError, ObjectId } from "mongodb";
import {
  ACCOUNT_OPERATION_STALE_MS,
  noActiveAccountEventWrite,
  noActiveAccountOperation,
  withAccountEventWrite,
  withAccountMutation,
} from "../../../src/core/accountLifecycle.js";
import { redis } from "../../../src/core/redis.js";

function fakeClock(t: TestContext) {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  return () => {
    now += ACCOUNT_OPERATION_STALE_MS + 1000;
  };
}

function fakeMutation(t: TestContext, userId: ObjectId) {
  let token: string | undefined;
  t.mock.method(redis, "set", async () => "OK");
  t.mock.method(redis, "eval", async () => 1);
  t.mock.method(
    Collection.prototype,
    "findOneAndUpdate",
    async (
      _filter: unknown,
      update: { $set: { lifecycleOperation: string } },
    ) => {
      token = update.$set.lifecycleOperation;
      return { _id: userId };
    },
  );
  return () => {
    assert.ok(token);
    return token;
  };
}

function blockedMutationTokens(): string[] {
  const [, condition] = noActiveAccountOperation().$or;
  assert.ok(condition?.lifecycleOperation.$nin);
  return condition.lifecycleOperation.$nin;
}

test("an uncertain mutation keeps a full grace period if its timestamp refresh fails", async (t) => {
  const advancePastGrace = fakeClock(t);
  const userId = new ObjectId();
  const token = fakeMutation(t, userId);
  const lostReply = new MongoNetworkError("Mutation outcome was not confirmed");
  t.mock.method(console, "error", () => undefined);
  t.mock.method(
    Collection.prototype,
    "updateOne",
    async (
      _filter: unknown,
      update: { $set?: { lifecycleOperationAt: Date } },
    ) => {
      assert.ok(update.$set?.lifecycleOperationAt);
      throw new MongoNetworkError("Registration timestamp refresh failed");
    },
  );

  await assert.rejects(
    withAccountMutation(userId, async () => {
      advancePastGrace();
      assert.ok(blockedMutationTokens().includes(token()));
      throw lostReply;
    }),
    (error) => error === lostReply,
  );
  assert.ok(blockedMutationTokens().includes(token()));

  advancePastGrace();
  assert.ok(!blockedMutationTokens().includes(token()));
});

test("a registration cleanup failure does not replace a successful mutation result", async (t) => {
  const advancePastGrace = fakeClock(t);
  const userId = new ObjectId();
  const token = fakeMutation(t, userId);
  t.mock.method(console, "error", () => undefined);
  t.mock.method(
    Collection.prototype,
    "updateOne",
    async (
      _filter: unknown,
      update: { $unset?: { lifecycleOperation: string } },
    ) => {
      assert.equal(update.$unset?.lifecycleOperation, "");
      throw new MongoNetworkError("Registration cleanup failed");
    },
  );

  const result = await withAccountMutation(userId, async () => {
    advancePastGrace();
    return "applied";
  });
  assert.equal(result, "applied");
  assert.ok(blockedMutationTokens().includes(token()));

  advancePastGrace();
  assert.ok(!blockedMutationTokens().includes(token()));
});

test("each retry of a stable event gets a fresh write registration", async (t) => {
  const advancePastGrace = fakeClock(t);
  const userId = new ObjectId();
  const eventId = new ObjectId();
  const registered = new Set<string>();
  const attempts: string[] = [];
  t.mock.method(
    Collection.prototype,
    "updateOne",
    async (
      _filter: unknown,
      update: {
        $addToSet?: { lifecycleEventWrites: string };
        $pull?: { lifecycleEventWrites: string | { $in: string[] } };
      },
    ) => {
      const registration = update.$addToSet?.lifecycleEventWrites;
      if (registration) {
        registered.add(registration);
        attempts.push(registration);
      }
      const removal = update.$pull?.lifecycleEventWrites;
      for (const token of typeof removal === "string"
        ? [removal]
        : (removal?.$in ?? [])) {
        registered.delete(token);
      }
      return { matchedCount: 1 };
    },
  );

  const lostReply = new MongoNetworkError("Event outcome was not confirmed");
  await assert.rejects(
    withAccountEventWrite(userId, eventId, () => Promise.reject(lostReply)),
    (error) => error === lostReply,
  );
  const first = attempts[0];
  assert.ok(first);
  await withAccountEventWrite(userId, eventId, async () => {
    assert.notEqual(attempts[1], first);
  });
  assert.deepEqual([...registered], [first]);

  advancePastGrace();
  const erasureSnapshot =
    noActiveAccountEventWrite().lifecycleEventWrites.$not.$elemMatch.$nin;
  assert.ok(erasureSnapshot.includes(first));
  await withAccountEventWrite(userId, eventId, async () => {
    const current = attempts[2];
    assert.ok(current);
    assert.ok(registered.has(current));
    assert.ok(!erasureSnapshot.includes(current));
  });
  assert.equal(registered.size, 0);
});
