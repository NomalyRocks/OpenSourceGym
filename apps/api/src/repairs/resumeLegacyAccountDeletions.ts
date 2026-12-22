import type { Db } from "mongodb";
import { db, isDuplicateKeyError, userCollection } from "../core/db.js";

const MARKER_ID = "resume-legacy-account-deletions-v2";

export async function resumeLegacyAccountDeletions(database: Db = db) {
  const markers = database.collection<{ _id: string }>("migration_markers");
  if (await markers.findOne({ _id: MARKER_ID })) return;

  const requests = database.collection("deletion_requests");
  const audit = database.collection("audit_logs");
  const unfinished = { status: "approved", legacyCleanupTransferredTo: null };
  let reopenedCount = 0;
  let transferredCount = 0;
  for await (const request of requests.find(unfinished)) {
    if (
      await audit.findOne({
        _id: request._id,
        action: "account-deletion-approved",
        "details.deletionRequestId": request._id.toString(),
      })
    )
      continue;

    const user = await userCollection(database).findOne(
      { _id: request.userId },
      { projection: { _id: 1 } },
    );
    const startedAt =
      request.erasureStartedAt ??
      (user ? null : (request.resolvedAt ?? new Date()));
    const emails =
      typeof request.email === "string" && request.email ? [request.email] : [];
    for (;;) {
      const pending = await requests.findOneAndUpdate(
        { userId: request.userId, status: "pending" },
        [
          {
            $set: {
              erasureStartedAt: {
                $ifNull: ["$erasureStartedAt", startedAt ?? new Date()],
              },
              erasureEmails: {
                $setUnion: [
                  { $ifNull: ["$erasureEmails", []] },
                  { $literal: emails },
                ],
              },
            },
          },
        ],
      );
      if (pending) {
        await requests.updateOne(
          { _id: request._id, ...unfinished },
          { $set: { legacyCleanupTransferredTo: pending._id } },
        );
        transferredCount++;
        break;
      }
      try {
        const result = await requests.updateOne(
          { _id: request._id, ...unfinished },
          {
            $set: { status: "pending", erasureStartedAt: startedAt },
            $unset: { resolvedAt: "", resolvedBy: "" },
          },
        );
        reopenedCount += result.modifiedCount;
        break;
      } catch (error) {
        if (!isDuplicateKeyError(error)) throw error;
      }
    }
  }
  await markers.updateOne(
    { _id: MARKER_ID },
    {
      $setOnInsert: {
        completedAt: new Date(),
        reopenedCount,
        transferredCount,
      },
    },
    { upsert: true },
  );
  console.log(
    `Legacy account deletion repair: ${reopenedCount} reopened, ${transferredCount} transferred.`,
  );
}
