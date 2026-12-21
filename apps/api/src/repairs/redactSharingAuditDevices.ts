import type { Db } from "mongodb";
import { db } from "../core/db.js";

const MARKER_ID = "redact-sharing-audit-devices-v1";

export async function redactSharingAuditDevices(
  database: Db = db,
): Promise<void> {
  const markers = database.collection<{ _id: string; completedAt: Date }>(
    "migration_markers",
  );
  if (await markers.findOne({ _id: MARKER_ID })) return;

  await database
    .collection("audit_logs")
    .updateMany(
      { action: "sharing-signal" },
      { $unset: { "details.deviceId": "", "details.prevDeviceId": "" } },
    );
  await markers.updateOne(
    { _id: MARKER_ID },
    { $setOnInsert: { completedAt: new Date() } },
    { upsert: true },
  );
}
