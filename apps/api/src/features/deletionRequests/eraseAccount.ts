import type { ObjectId } from "mongodb";
import {
  erasedUsersKey,
  noActiveAccountEventWrite,
  noActiveAccountOperation,
} from "../../core/accountLifecycle.js";
import {
  clearEmailVerification,
  revokeUserSessions,
} from "../../auth/sessions.js";
import { logAudit } from "../../core/audit.js";
import {
  db,
  toObjectId,
  userCollection,
  weightHistoryCollection,
} from "../../core/db.js";
import type { SessionUser } from "../../core/middleware.js";
import { redis } from "../../core/redis.js";
import { reconcilePhoneConflictsAfterUserChange } from "../../repairs/phoneBackfill.js";
import { scrubQueuedEntryEvents } from "../gate/eventQueue.js";
import { withGateUserLifecycleLock } from "../gate/locks.js";
import { FP_CHURN_KEY, QR_BLOCK_KEY, QR_LOC_KEY } from "../gate/sharing.js";
import { markOutsideEverywhere } from "../gyms/occupancy.js";
import { reconcileMemberBillingAudit } from "../payments/auditRecovery.js";
import {
  anonymisePaymentsForUser,
  redactDetachedCustomSaleLabels,
  REDACTED_CUSTOM_SALE_LABEL,
} from "../payments/payments.js";
import { deleteUserProfilePhotoForAccountDeletion } from "../profilePhoto/profilePhoto.js";
import {
  finishPendingSubscriptionChanges,
  subscriptionUserLockKey,
  SubscriptionLockTimeoutError,
  USER_LOCK_LEASE_MS,
  USER_LOCK_WAIT_MS,
  withRedisLock,
} from "../subscriptions/subscriptions.js";

export type ErasureConflict =
  "missing" | "resolved" | "member-only" | "photo-failed" | "busy";

const clearedRequestFields = { email: null, name: null, reason: null };

async function sweepPhotos(userId: string): Promise<boolean> {
  try {
    await deleteUserProfilePhotoForAccountDeletion(userId);
    return true;
  } catch (error) {
    console.error(
      "Failed to delete profile photos during account deletion",
      error,
    );
    return false;
  }
}

export async function eraseAccount(
  requestId: ObjectId,
  actor: Pick<SessionUser, "id" | "email">,
): Promise<ErasureConflict | undefined> {
  const requests = db.collection("deletion_requests");
  const request = await requests.findOne({ _id: requestId });
  if (!request) return "missing";
  if (request.status !== "pending") return "resolved";
  const targetId = request.userId as ObjectId;
  const userId = targetId.toHexString();
  const pending = { _id: requestId, status: "pending" };

  try {
    return await withGateUserLifecycleLock(userId, (assertLifecycleOwned) =>
      withRedisLock(
        subscriptionUserLockKey(userId),
        USER_LOCK_LEASE_MS,
        USER_LOCK_WAIT_MS,
        async (
          assertSubscriptionOwned,
        ): Promise<ErasureConflict | undefined> => {
          const assertOwned = async () => {
            await assertLifecycleOwned();
            await assertSubscriptionOwned();
          };
          if (!(await requests.findOne(pending))) return "resolved";
          const users = userCollection();
          const memberRole = {
            $or: [
              { role: "member" as const },
              { role: { $type: "null" as const } },
              { role: { $exists: false } },
            ],
          };
          await assertOwned();
          const user = await users.findOneAndUpdate(
            {
              _id: targetId,
              $and: [
                memberRole,
                noActiveAccountOperation(),
                noActiveAccountEventWrite(),
                {
                  $or: [
                    { erasureRequestId: { $exists: false } },
                    { erasureRequestId: requestId },
                  ],
                },
              ],
            },
            { $set: { erasureRequestId: requestId } },
            { returnDocument: "after" },
          );
          if (!user) {
            const current = await users.findOne({ _id: targetId });
            if (current && (current.role ?? "member") !== "member")
              return "member-only";
            if (current) return "busy";
          }

          const emails = new Set<string>(
            (await requests.distinct("email", { userId: targetId })).filter(
              (email): email is string =>
                typeof email === "string" && email !== "",
            ),
          );
          if (user?.email) emails.add(user.email);
          const started = await requests.findOneAndUpdate(
            pending,
            [
              {
                $set: {
                  erasureStartedAt: { $ifNull: ["$erasureStartedAt", "$$NOW"] },
                  erasureEmails: {
                    $setUnion: [
                      { $ifNull: ["$erasureEmails", []] },
                      { $literal: [...emails] },
                    ],
                  },
                },
              },
            ],
            { returnDocument: "after" },
          );
          if (!started) {
            await users.updateOne(
              { _id: targetId, erasureRequestId: requestId },
              { $unset: { erasureRequestId: "" } },
            );
            return "resolved";
          }

          if (!(await sweepPhotos(userId))) return "photo-failed";

          await assertOwned();
          for (const email of started.erasureEmails as string[]) {
            await clearEmailVerification(email, targetId);
          }
          await redis.sAdd(erasedUsersKey, userId);
          await revokeUserSessions(userId);
          await assertOwned();
          const deleted = await users.deleteOne({
            _id: targetId,
            erasureRequestId: requestId,
            ...memberRole,
          });
          if (!deleted.deletedCount) {
            const remaining = await users.findOne(
              { _id: targetId },
              { projection: { role: 1 } },
            );
            if (remaining)
              return (remaining.role ?? "member") === "member"
                ? "busy"
                : "member-only";
          }
          await revokeUserSessions(userId);
          for (const email of started.erasureEmails as string[]) {
            await clearEmailVerification(email, targetId);
          }

          if (!(await sweepPhotos(userId))) return "photo-failed";
          // Finishing a cancellation deletes its period, the only record that
          // may still mark an old payment's label as custom.
          await assertOwned();
          await reconcileMemberBillingAudit(targetId, db, assertOwned);
          await eraseCustomSaleLabels(targetId, userId);
          // The periods erased below carry the plan of an interrupted
          // cancellation, including the audit rows it still owes.
          await finishPendingSubscriptionChanges(targetId, assertOwned);
          await assertOwned();
          await eraseRelatedData(
            targetId,
            userId,
            requestId,
            started.erasureEmails as string[],
          );

          // The request's ObjectId gives the audit upsert a unique key across retries.
          await assertOwned();
          const auditCollection = db.collection("audit_logs");
          const legacyAudit = await auditCollection.findOne(
            {
              action: "account-deletion-approved",
              targetId: userId,
              "details.deletionRequestId": { $exists: false },
            },
            { sort: { at: 1, _id: 1 } },
          );
          await logAudit(
            legacyAudit
              ? {
                  id: String(legacyAudit.actorId),
                  email: legacyAudit.actorEmail ?? null,
                }
              : actor,
            "account-deletion-approved",
            userId,
            {
              deletionRequestId: requestId.toHexString(),
            },
            null,
            requestId,
          );

          if (legacyAudit) {
            await auditCollection.deleteMany({
              action: "account-deletion-approved",
              targetId: userId,
              "details.deletionRequestId": { $exists: false },
            });
          }
          const audit = await auditCollection.findOne({ _id: requestId });
          if (!audit) throw new Error("Approval audit could not be read.");
          await assertOwned();
          const finalized = await requests.updateOne(pending, {
            $set: {
              ...clearedRequestFields,
              status: "approved",
              resolvedAt: new Date(),
              resolvedBy: audit.actorId,
            },
            $unset: { erasureEmails: "" },
          });
          if (!finalized.matchedCount) return "resolved";
        },
      ),
    );
  } catch (error) {
    if (error instanceof SubscriptionLockTimeoutError) return "busy";
    throw error;
  }
}

async function eraseCustomSaleLabels(
  targetId: ObjectId,
  userId: string,
): Promise<void> {
  // Retain anonymous financial records so cash reports continue to add up.
  const subscriptions = db.collection("subscriptions");
  const [customSales, catalogSales] = await Promise.all([
    subscriptions.distinct("_id", {
      userId: targetId,
      "sale.packageId": { $type: "null" },
    }),
    subscriptions.distinct("_id", {
      userId: targetId,
      "sale.packageId": { $type: "objectId" },
    }),
  ]);
  const audit = db.collection("audit_logs");
  const customSaleIds = new Set(customSales.map((id) => id.toString()));
  const catalogSaleIds = new Set(catalogSales.map((id) => id.toString()));
  // Older audit writers stored the caller's hex spelling rather than Mongo's.
  const target = new RegExp(`^${userId}$`, "i");
  const retainedSales = audit.find(
    { targetId: target, action: "subscription-created" },
    { projection: { details: 1 } },
  );
  for await (const row of retainedSales) {
    const id =
      typeof row.details?.subscriptionId === "string"
        ? toObjectId(row.details.subscriptionId)?.toHexString()
        : undefined;
    if (
      id &&
      typeof row.details.packageId === "string" &&
      toObjectId(row.details.packageId)
    ) {
      catalogSaleIds.add(id);
    } else if (
      id &&
      (row.details.custom === true || row.details.packageId === null)
    ) {
      customSaleIds.add(id);
    }
  }
  // Keep proven catalog labels and receipt totals, including legacy catalog
  // snapshots that predate packageId on payment documents.
  for (const id of catalogSaleIds) customSaleIds.delete(id);
  await redactDetachedCustomSaleLabels([...customSaleIds], db);
  await anonymisePaymentsForUser(
    userId,
    db,
    [...customSaleIds],
    [...catalogSaleIds],
  );
  await audit.updateMany(
    {
      targetId: target,
      action: "subscription-created",
      $or: [
        { "details.custom": true },
        { "details.packageId": { $type: "null" } },
      ],
    },
    { $set: { "details.package": REDACTED_CUSTOM_SALE_LABEL } },
  );
  await audit.updateMany(
    {
      targetId: target,
      action: "payment-recorded",
      $and: [
        { "details.subscriptionId": { $nin: [...catalogSaleIds] } },
        { "details.packageId": { $not: /^[a-f0-9]{24}$/i } },
      ],
    },
    { $set: { "details.packageName": REDACTED_CUSTOM_SALE_LABEL } },
  );
}

async function eraseRelatedData(
  targetId: ObjectId,
  userId: string,
  requestId: ObjectId,
  emails: string[],
): Promise<void> {
  for (const collection of [
    "account",
    "subscription_freezes",
    "twoFactor",
    "renewal_reminders",
    "sharing_signals",
  ]) {
    await db.collection(collection).deleteMany({ userId: targetId });
  }
  await db
    .collection("renewal_reminders")
    .updateMany({ sentBy: { $in: emails } }, { $set: { sentBy: null } });
  await weightHistoryCollection().deleteMany({ userId });
  await redis.del([
    QR_LOC_KEY(userId),
    QR_BLOCK_KEY(userId),
    FP_CHURN_KEY(userId),
    `og:mfa-fail:${userId}`,
  ]);
  await markOutsideEverywhere(userId);

  // Clear reception notes while the member identifier still selects those rows.
  // Keep the anonymized gate history for statistics.
  const events = db.collection("entry_events");
  await events.updateMany(
    { userId, source: "reception" },
    { $set: { staffReason: null } },
  );
  await events.updateMany(
    { userId },
    {
      $set: {
        userId: null,
        memberName: null,
        distanceM: null,
        autoExitedGymId: null,
      },
    },
  );
  await events.updateMany({ actorId: userId }, { $set: { actorName: null } });
  await scrubQueuedEntryEvents(userId);

  const audit = db.collection("audit_logs");
  await db.collection("subscriptions").deleteMany({ userId: targetId });

  await audit.updateMany({ actorId: userId }, { $set: { actorEmail: null } });
  await audit.updateMany(
    {
      targetId: userId,
      action: {
        $in: [
          "member-banned",
          "member-unbanned",
          "account-deletion-requested",
          "payment-voided",
        ],
      },
    },
    { $unset: { "details.reason": "", "details.previousReason": "" } },
  );
  await audit.updateMany(
    {
      targetId: userId,
      action: { $in: ["gate-opened-by-staff", "gate-open-refused"] },
    },
    { $unset: { "details.staffReason": "" } },
  );

  // This request's PII is cleared only in the final status update.
  await db
    .collection("deletion_requests")
    .updateMany(
      { userId: targetId, _id: { $ne: requestId } },
      { $set: clearedRequestFields },
    );
  await db
    .collection("deletion_requests")
    .updateMany(
      { "requestedBy.id": userId },
      { $set: { "requestedBy.name": "" } },
    );
  await audit.updateMany(
    {
      targetId: userId,
      action: {
        $in: [
          "subscription-frozen",
          "subscription-unfrozen",
          "subscription-gyms-updated",
        ],
      },
    },
    { $set: { details: null } },
  );
  await reconcilePhoneConflictsAfterUserChange(userId);
}
