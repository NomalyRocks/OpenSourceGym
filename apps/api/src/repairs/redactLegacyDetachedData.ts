import { ObjectId, type Db } from "mongodb";
import { db, toObjectId } from "../core/db.js";
import {
  redactDetachedCustomSaleLabels,
  REDACTED_CUSTOM_SALE_LABEL,
} from "../features/payments/payments.js";

const MARKER_ID = "redact-legacy-detached-data-v1";
const BATCH_SIZE = 200;

/**
 * Older successful erasures detached payments and entry events before the
 * newer redaction fields existed. Repair only explicitly detached rows.
 * A label is redacted only when stored provenance or a surviving sale audit
 * proves its exact subscription was custom; unknown histories are not guessed.
 */
export async function redactLegacyDetachedData(
  database: Db = db,
): Promise<void> {
  const markers = database.collection<{ _id: string }>("migration_markers");
  if (await markers.findOne({ _id: MARKER_ID })) return;

  const entries = database.collection("entry_events");
  const detached = {
    userId: { $type: "null" as const },
    memberName: { $type: "null" as const },
    $or: [
      { distanceM: { $type: "number" as const } },
      { autoExitedGymId: { $type: "string" as const } },
      { staffReason: { $type: "string" as const } },
    ],
  };
  const events = entries.find(detached, {
    projection: { _id: 1 },
    batchSize: BATCH_SIZE,
  });
  let entryIds: ObjectId[] = [];
  async function redactEntries() {
    if (!entryIds.length) return;
    await entries.updateMany(
      { _id: { $in: entryIds }, ...detached },
      { $set: { distanceM: null, autoExitedGymId: null, staffReason: null } },
    );
    entryIds = [];
  }
  for await (const entry of events) {
    entryIds.push(entry._id);
    if (entryIds.length >= BATCH_SIZE) await redactEntries();
  }
  await redactEntries();

  const audits = database.collection("audit_logs").find(
    {
      action: "subscription-created",
      "details.subscriptionId": { $type: "string" },
      $or: [
        { "details.custom": true },
        { "details.packageId": { $type: "null" } },
      ],
    },
    { projection: { "details.subscriptionId": 1 }, batchSize: BATCH_SIZE },
  );
  const customSaleIds = new Set<string>();
  async function redactPayments() {
    if (!customSaleIds.size) return;
    await redactDetachedCustomSaleLabels([...customSaleIds], database);
    customSaleIds.clear();
  }
  const detachedCustomPayments = database.collection("payments").find(
    {
      userId: { $type: "null" },
      packageId: { $type: "null" },
      subscriptionId: { $type: "objectId" },
      packageName: { $ne: REDACTED_CUSTOM_SALE_LABEL },
    },
    { projection: { subscriptionId: 1 }, batchSize: BATCH_SIZE },
  );
  for await (const row of detachedCustomPayments) {
    if (row.subscriptionId instanceof ObjectId) {
      customSaleIds.add(row.subscriptionId.toHexString());
    }
    if (customSaleIds.size >= BATCH_SIZE) await redactPayments();
  }
  for await (const row of audits) {
    const id = toObjectId(row.details.subscriptionId);
    if (id) customSaleIds.add(id.toHexString());
    if (customSaleIds.size >= BATCH_SIZE) await redactPayments();
  }
  await redactPayments();

  await markers.updateOne(
    { _id: MARKER_ID },
    { $setOnInsert: { completedAt: new Date() } },
    { upsert: true },
  );
}
