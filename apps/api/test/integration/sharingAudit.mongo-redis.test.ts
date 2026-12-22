import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { ObjectId } from "mongodb";

const mongoUri = process.env.TEST_MONGODB_URI;
const redisUri = process.env.TEST_REDIS_URL;

test(
  "sharing audits retain approved details and repair only historical sharing rows once",
  { skip: !mongoUri || !redisUri },
  async () => {
    process.env.MONGODB_URI = `${mongoUri}/opengym_sharing_${randomUUID().replaceAll("-", "")}`;
    process.env.REDIS_URL = redisUri!;
    process.env.BETTER_AUTH_URL = "http://localhost:3000";
    process.env.BETTER_AUTH_SECRET = "sharing-audit-integration-test-secret";
    const [
      { db, mongoClient },
      { recordSharingSignal },
      { redactSharingAuditDevices },
    ] = await Promise.all([
      import("../../src/core/db.js"),
      import("../../src/features/gate/sharing.js"),
      import("../../src/repairs/redactSharingAuditDevices.js"),
    ]);

    await mongoClient.connect();
    try {
      const audit = db.collection("audit_logs");
      const gymId = new ObjectId().toHexString();
      const actor = {
        id: new ObjectId().toHexString(),
        email: "member@example.com",
      };
      const privateDetails = {
        deviceId: "current-device",
        prevDeviceId: "previous-device",
      };
      const meta = {
        ...privateDetails,
        lat: 1,
        lng: 2,
        distanceM: 500,
        speedKmh: 130,
        fromGymId: gymId,
        toGymId: new ObjectId().toHexString(),
        distinctFingerprints: 4,
        futureMetadata: "private",
      };
      await recordSharingSignal(actor, "location-inconsistency", meta, gymId);
      assert.deepEqual((await audit.findOne({ targetId: actor.id }))?.details, {
        kind: "location-inconsistency",
        distanceM: meta.distanceM,
        speedKmh: meta.speedKmh,
        fromGymId: meta.fromGymId,
        toGymId: meta.toGymId,
        distinctFingerprints: meta.distinctFingerprints,
      });
      assert.deepEqual(
        (
          await db
            .collection("sharing_signals")
            .findOne({ userId: new ObjectId(actor.id) })
        )?.meta,
        meta,
      );

      const old = await audit.insertOne({
        action: "sharing-signal",
        details: { ...privateDetails, distanceM: 42 },
      });
      const reception = await audit.insertOne({
        action: "gate-opened-by-staff",
        details: { deviceId: "reception-turnstile" },
      });
      await redactSharingAuditDevices(db);
      assert.deepEqual(
        (await audit.findOne({ _id: old.insertedId }))?.details,
        { distanceM: 42 },
      );
      assert.deepEqual(
        (await audit.findOne({ _id: reception.insertedId }))?.details,
        { deviceId: "reception-turnstile" },
      );
      assert.equal(
        await db
          .collection<{ _id: string }>("migration_markers")
          .countDocuments({ _id: "redact-sharing-audit-devices-v1" }),
        1,
      );
      const later = await audit.insertOne({
        action: "sharing-signal",
        details: privateDetails,
      });
      await redactSharingAuditDevices(db);
      assert.deepEqual(
        (await audit.findOne({ _id: later.insertedId }))?.details,
        privateDetails,
      );
    } finally {
      await db.dropDatabase();
      await mongoClient.close();
    }
  },
);
