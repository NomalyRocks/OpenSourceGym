import type { ObjectId } from "mongodb";
import { revokeUserSessions } from "../../auth/sessions.js";
import { logAudit } from "../../core/audit.js";
import { db, userCollection, weightHistoryCollection } from "../../core/db.js";
import type { SessionUser } from "../../core/middleware.js";
import { redis } from "../../core/redis.js";
import { reconcilePhoneConflictsAfterUserChange } from "../../repairs/phoneBackfill.js";
import { scrubQueuedEntryEvents } from "../gate/eventQueue.js";
import { withGateUserLifecycleLock } from "../gate/locks.js";
import { FP_CHURN_KEY, QR_BLOCK_KEY, QR_LOC_KEY } from "../gate/sharing.js";
import { markOutsideEverywhere } from "../gyms/occupancy.js";
import { anonymisePaymentsForUser } from "../payments/payments.js";
import { deleteUserProfilePhotoForAccountDeletion } from "../profilePhoto/profilePhoto.js";
import {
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
          const user = await users.findOne(
            { _id: targetId },
            { projection: { role: 1 } },
          );
          if (user && (user.role ?? "member") !== "member")
            return "member-only";

          await assertOwned();
          await revokeUserSessions(userId);
          if (!(await sweepPhotos(userId))) return "photo-failed";

          await assertOwned();
          const started = await requests.updateOne(pending, [
            {
              $set: {
                erasureStartedAt: { $ifNull: ["$erasureStartedAt", "$$NOW"] },
              },
            },
          ]);
          if (!started.matchedCount) return "resolved";

          await assertOwned();
          // Delete the user first so late writers can recognize a deleted account.
          const deleted = await users.deleteOne({
            _id: targetId,
            $or: [
              { role: "member" },
              { role: { $type: "null" } },
              { role: { $exists: false } },
            ],
          });
          if (
            !deleted.deletedCount &&
            (await users.findOne({ _id: targetId }))
          ) {
            await assertOwned();
            await requests.updateOne(pending, {
              $unset: { erasureStartedAt: "" },
            });
            return "member-only";
          }

          // An upload may have started between the first sweep and the user delete.
          if (!(await sweepPhotos(userId))) return "photo-failed";
          await assertOwned();
          await eraseRelatedData(targetId, userId, requestId);

          // The request's ObjectId gives the audit upsert a unique key across retries.
          await assertOwned();
          await logAudit(
            actor,
            "account-deletion-approved",
            userId,
            {
              deletionRequestId: requestId.toHexString(),
            },
            null,
            requestId,
          );

          await assertOwned();
          const finalized = await requests.updateOne(pending, {
            $set: {
              ...clearedRequestFields,
              status: "approved",
              resolvedAt: new Date(),
              resolvedBy: actor.id,
            },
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

async function eraseRelatedData(
  targetId: ObjectId,
  userId: string,
  requestId: ObjectId,
): Promise<void> {
  for (const collection of [
    "account",
    "subscriptions",
    "subscription_freezes",
    "twoFactor",
    "renewal_reminders",
    "sharing_signals",
  ]) {
    await db.collection(collection).deleteMany({ userId: targetId });
  }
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
    { $set: { userId: null, memberName: null } },
  );
  await events.updateMany({ actorId: userId }, { $set: { actorName: null } });
  await scrubQueuedEntryEvents(userId);

  // Retain anonymous financial records so cash reports continue to add up.
  await anonymisePaymentsForUser(userId);

  const audit = db.collection("audit_logs");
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
  await reconcilePhoneConflictsAfterUserChange(userId);
}
