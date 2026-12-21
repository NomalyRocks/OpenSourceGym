import type { Db } from "mongodb";
import { db, isDuplicateKeyError, userCollection } from "../core/db.js";

const MARKER_ID = "resume-legacy-account-deletions";

export async function resumeLegacyAccountDeletions(database: Db = db) {
  const markers = database.collection<{ _id: string }>("migration_markers");
  if (await markers.findOne({ _id: MARKER_ID })) return;

  const requests = database.collection("deletion_requests");
  const unfinished = { status: "approved", email: { $ne: null } };
  let reopenedCount = 0;
  let skippedCount = 0;
  for await (const request of requests.find(unfinished)) {
    if (await requests.findOne({ userId: request.userId, status: "pending" })) {
      skippedCount++;
      continue;
    }
    const user = await userCollection(database).findOne(
      { _id: request.userId },
      { projection: { _id: 1 } },
    );
    try {
      const result = await requests.updateOne(
        { _id: request._id, ...unfinished },
        {
          $set: {
            status: "pending",
            erasureStartedAt: user ? null : (request.resolvedAt ?? null),
          },
          $unset: { resolvedAt: "", resolvedBy: "" },
        },
      );
      reopenedCount += result.modifiedCount;
    } catch (error) {
      // Another pending request may have been created after the precheck.
      if (!isDuplicateKeyError(error)) throw error;
      skippedCount++;
    }
  }
  await markers.updateOne(
    { _id: MARKER_ID },
    { $setOnInsert: { completedAt: new Date(), reopenedCount, skippedCount } },
    { upsert: true },
  );
  console.log(
    `Legacy account deletion repair: ${reopenedCount} reopened, ${skippedCount} skipped.`,
  );
}
