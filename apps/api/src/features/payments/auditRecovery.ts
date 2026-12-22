import { ObjectId, type Db } from "mongodb";
import {
  AccountUnavailableError,
  withAccountMutation,
} from "../../core/accountLifecycle.js";
import { db } from "../../core/db.js";
import {
  SubscriptionLockTimeoutError,
  withRedisLock,
} from "../../core/redisLock.js";
import {
  publishSubscriptionSaleAudit,
  subscriptionCollection,
  subscriptionUserLockKey,
  USER_LOCK_LEASE_MS,
  USER_LOCK_WAIT_MS,
} from "../subscriptions/subscriptions.js";
import {
  publishPaymentRecordedAudit,
  publishPaymentVoidAudit,
} from "./auditEvents.js";
import { paymentCollection } from "./paymentStore.js";

const pendingRecord = { paymentAuditPending: true } as const;
const pendingVoid = { "void.auditPending": true } as const;
const pendingSale = { saleAuditPending: { $exists: true } } as const;

/**
 * Caller holds the account and subscription locks. Erasure uses this before
 * scrubbing data so no late recovery can reintroduce erased names or reasons.
 */
export async function reconcileMemberBillingAudit(
  targetId: ObjectId,
  database: Db = db,
  assertOwned?: () => Promise<void>,
): Promise<void> {
  const userId = targetId.toHexString();
  const payments = paymentCollection(database).find({
    userId,
    $or: [pendingRecord, pendingVoid],
  });
  for await (const payment of payments) {
    if (payment.paymentAuditPending) {
      await publishPaymentRecordedAudit(
        payment,
        database,
        null,
        undefined,
        assertOwned,
      );
    }
    if (payment.void?.auditPending && payment.void.auditId) {
      await publishPaymentVoidAudit(
        payment,
        payment.void.auditId,
        database,
        null,
        assertOwned,
      );
    }
  }
  const subscriptions = subscriptionCollection(database).find({
    userId: targetId,
    ...pendingSale,
  });
  for await (const subscription of subscriptions) {
    await publishSubscriptionSaleAudit(
      subscription,
      database,
      null,
      assertOwned,
    );
  }
}

/** Retry a member in the next pass if it is busy or a write did not settle. */
export async function reconcilePendingBillingAudits(
  database: Db = db,
): Promise<number> {
  const [records, voids, sales] = await Promise.all([
    paymentCollection(database).distinct("userId", pendingRecord),
    paymentCollection(database).distinct("userId", pendingVoid),
    subscriptionCollection(database).distinct("userId", pendingSale),
  ]);
  const pending = new Set(
    [...records, ...voids, ...sales.map((id) => id.toHexString())].filter(
      (id): id is string => typeof id === "string" && ObjectId.isValid(id),
    ),
  );
  let reconciled = 0;
  for (const userId of pending) {
    try {
      await withAccountMutation(
        userId,
        async (_user, assertAccountOwned) =>
          withRedisLock(
            subscriptionUserLockKey(userId),
            USER_LOCK_LEASE_MS,
            USER_LOCK_WAIT_MS,
            (assertSubscriptionOwned) =>
              reconcileMemberBillingAudit(
                new ObjectId(userId),
                database,
                async () => {
                  await assertAccountOwned();
                  await assertSubscriptionOwned();
                },
              ),
          ),
        database,
      );
      reconciled++;
    } catch (error) {
      if (!(
        error instanceof AccountUnavailableError ||
        error instanceof SubscriptionLockTimeoutError
      )) {
        console.error(
          "Billing audit recovery will retry:",
          error instanceof Error ? error.name : "unknown error",
        );
      }
    }
  }
  return reconciled;
}

const RECOVERY_INTERVAL_MS = 60_000;

export interface BillingAuditReconciler {
  runOnce(): Promise<number>;
  stop(): Promise<void>;
}

export function startBillingAuditReconciler(): BillingAuditReconciler {
  let inFlight: Promise<number> | undefined;
  let stopped = false;
  function runOnce(): Promise<number> {
    if (stopped) return Promise.resolve(0);
    return (inFlight ??= reconcilePendingBillingAudits().finally(() => {
      inFlight = undefined;
    }));
  }
  function tick(): void {
    void runOnce().catch((error: unknown) => {
      console.error(
        "Billing audit sweep will retry:",
        error instanceof Error ? error.name : "unknown error",
      );
    });
  }
  const timer = setInterval(tick, RECOVERY_INTERVAL_MS);
  timer.unref();
  tick();
  return {
    runOnce,
    async stop() {
      stopped = true;
      clearInterval(timer);
      await inFlight?.catch(() => undefined);
    },
  };
}
