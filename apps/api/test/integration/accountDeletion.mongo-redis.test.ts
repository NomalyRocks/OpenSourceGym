import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  DeleteObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { Collection, MongoNetworkError, ObjectId, type Filter } from "mongodb";
import sharp from "sharp";
import type { ErrorRequestHandler } from "express";
import type { ApiErrorResponse, DeletionRequest, Page } from "@opengym/shared";

const mongoUri = process.env.TEST_MONGODB_URI;
const redisUri = process.env.TEST_REDIS_URL;
const queue = "og:entry-events";
const dead = "og:entry-events:dead";
const processing = "og:entry-events:processing";

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function pausePoint() {
  return { reached: signal(), release: signal() };
}

async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = await read();
    if (ready(value)) return value;
    assert.ok(
      Date.now() < deadline,
      "Timed out waiting for the expected state",
    );
    await delay(20);
  }
}

test(
  "resumable account deletion on standalone MongoDB and Redis",
  { skip: !mongoUri || !redisUri, timeout: 90_000 },
  async (t) => {
    process.env.MONGODB_URI = `${mongoUri}/opengym_deletion_${randomUUID().replaceAll("-", "")}`;
    const url = new URL(redisUri!);
    // Auth-storage tests in DB 5 touch only their own randomized keys.
    url.pathname = "/5";
    process.env.REDIS_URL = url.toString();
    process.env.BETTER_AUTH_URL = "http://127.0.0.1:3001";
    process.env.BETTER_AUTH_SECRET = "account-deletion-integration-test-secret";
    delete process.env.SMTP_HOST;
    process.env.R2_ACCOUNT_ID = "test";
    process.env.R2_ACCESS_KEY_ID = "test";
    process.env.R2_SECRET_ACCESS_KEY = "test";
    process.env.R2_BUCKET_NAME = "photos";
    process.env.R2_PUBLIC_BASE_URL = "https://photos.example.com";

    const [
      { default: express },
      { auth },
      { revokeUserSessions },
      { db, mongoClient },
      { redis, connectRedis },
      { ensureIndexes },
      { deletionRequestsRouter },
      { membersRouter },
      { subscriptionsRouter },
      { bodyRouter },
      { profileRouter },
      { deletionRequestRouter },
      { gateUserLifecycleLockKey },
      { enqueueEntryEvent, startEntryEventConsumer },
      {
        deleteUserProfilePhotoForAccountDeletion,
        startProfilePhotoCleanupReaper,
        storeUserProfilePhoto,
      },
      { resumeLegacyAccountDeletions },
      { redactLegacyDetachedData },
      { erasedUsersKey },
      { reconcilePhoneConflictsAfterUserChange },
      { sendRenewalReminder },
      { memberControlsRouter },
      { gateScanRouter },
      { sidedGateQrContent },
      { paymentsRouter },
      { subscriptionUserLockKey },
    ] = await Promise.all([
      import("express"),
      import("../../src/auth/auth.js"),
      import("../../src/auth/sessions.js"),
      import("../../src/core/db.js"),
      import("../../src/core/redis.js"),
      import("../../src/core/indexes.js"),
      import("../../src/features/deletionRequests/router.js"),
      import("../../src/features/members/router.js"),
      import("../../src/features/subscriptions/router.js"),
      import("../../src/features/me/bodyRouter.js"),
      import("../../src/features/me/profileRouter.js"),
      import("../../src/features/me/deletionRequestRouter.js"),
      import("../../src/features/gate/locks.js"),
      import("../../src/features/gate/eventQueue.js"),
      import("../../src/features/profilePhoto/profilePhoto.js"),
      import("../../src/repairs/resumeLegacyAccountDeletions.js"),
      import("../../src/repairs/redactLegacyDetachedData.js"),
      import("../../src/core/accountLifecycle.js"),
      import("../../src/repairs/phoneBackfill.js"),
      import("../../src/features/reports/renewals.js"),
      import("../../src/features/members/controlsRouter.js"),
      import("../../src/features/gate/router.js"),
      import("../../src/features/gate/gateQr.js"),
      import("../../src/features/payments/router.js"),
      import("../../src/features/subscriptions/subscriptions.js"),
    ]);

    const app = express();
    app.use(express.json());
    app.use(
      "/admin",
      deletionRequestsRouter,
      membersRouter,
      subscriptionsRouter,
      memberControlsRouter,
      paymentsRouter,
    );
    app.use(
      "/me",
      bodyRouter,
      profileRouter,
      deletionRequestRouter,
      gateScanRouter,
    );
    const onError: ErrorRequestHandler = (error, _req, res, next) => {
      if (res.headersSent) return next(error);
      res.status(500).json({ message: String(error) });
    };
    app.use(onError);
    const server = createServer(app);
    const users = db.collection("user");
    const requests = db.collection("deletion_requests");
    const events = db.collection("entry_events");
    const audit = db.collection("audit_logs");
    const createdUserIds: string[] = [];
    const signupKeys: string[] = [];
    const gymId = new ObjectId();
    let base = "";
    let phone = randomInt(100_000) * 100;

    const listCalls: Array<{ prefix: string; token?: string }> = [];
    const objects = new Set<string>();
    let pageSize = 500;
    let failKey: string | undefined;
    let beforePut: ((key: string) => Promise<void>) | undefined;
    const beforeList = new Map<string, () => Promise<void>>();
    t.mock.method(S3Client.prototype, "send", async (command: unknown) => {
      if (command instanceof ListObjectsV2Command) {
        const prefix = command.input.Prefix!;
        const token = command.input.ContinuationToken;
        listCalls.push({ prefix, token });
        await beforeList.get(prefix)?.();
        const matching = [...objects]
          .filter((key) => key.startsWith(prefix))
          .sort();
        const offset = Number(token ?? 0);
        const page = matching.slice(offset, offset + pageSize);
        const truncated = offset + pageSize < matching.length;
        return {
          Contents: page.map((Key) => ({ Key })),
          IsTruncated: truncated,
          NextContinuationToken: truncated
            ? String(offset + pageSize)
            : undefined,
        };
      }
      if (command instanceof PutObjectCommand) {
        const key = command.input.Key!;
        await beforePut?.(key);
        objects.add(key);
        return {};
      }
      if (command instanceof DeleteObjectCommand) {
        const key = command.input.Key!;
        if (key === failKey) throw new Error("Injected photo delete failure");
        objects.delete(key);
        return {};
      }
      assert.fail("Unexpected S3 command");
    });

    async function createUser(role = "member") {
      const email = `${randomUUID()}@example.com`;
      const reservedPhone = `+90539${String(++phone).padStart(7, "0")}`;
      const name = "Deletion fixture";
      const signup = await auth.api.signUpEmail({
        body: {
          email,
          name,
          password: "test-password-1234",
          firstName: "Deletion",
          lastName: "Fixture",
          phone: reservedPhone,
          dataProcessingAccepted: true,
          privacyAccepted: true,
        },
      });
      const id = signup.user.id;
      createdUserIds.push(id);
      signupKeys.push(`og:phone-signup:${reservedPhone}`);
      const oid = new ObjectId(id);
      await users.updateOne(
        { _id: oid },
        { $set: { role, emailVerified: true } },
      );
      const signin = await auth.api.signInEmail({
        body: { email, password: "test-password-1234" },
        returnHeaders: true,
      });
      const cookie = signin.headers.get("set-cookie")?.split(";", 1)[0];
      assert.ok(cookie);
      return { id, oid, email, name, cookie };
    }

    async function call<T = Partial<ApiErrorResponse>>(
      cookie: string,
      method: string,
      path: string,
      body?: unknown,
    ) {
      const response = await fetch(base + path, {
        method,
        headers: { cookie, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(12_000),
      });
      return { status: response.status, body: (await response.json()) as T };
    }

    async function seedRequest(member: Awaited<ReturnType<typeof createUser>>) {
      const { insertedId } = await requests.insertOne({
        userId: member.oid,
        requestedAt: new Date(),
        status: "pending",
        email: member.email,
        name: member.name,
        reason: "Sensitive note",
      });
      return insertedId;
    }

    function event(
      deviceId: string,
      userId: string,
      memberName = "Member name",
    ) {
      return {
        deviceId,
        deviceName: "Device",
        userId,
        memberName,
        allowed: true,
        reason: null,
        at: new Date().toISOString(),
        gymId: gymId.toHexString(),
        direction: "out",
        distanceM: null,
      };
    }

    try {
      await mongoClient.connect();
      await connectRedis();
      await ensureIndexes();
      await redis.del([queue, processing, dead]);
      await db
        .collection("gyms")
        .insertOne({ _id: gymId, name: "Deletion gym", active: true });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const owner = await createUser("owner");
      const approve = (id: ObjectId) =>
        call(owner.cookie, "POST", `/admin/deletion-requests/${id}/approve`);
      const reject = (id: ObjectId) =>
        call(owner.cookie, "POST", `/admin/deletion-requests/${id}/reject`);
      async function approvalCount(id: ObjectId) {
        const request = await requests.findOne({ _id: id });
        const rows = await audit
          .find({
            action: "account-deletion-approved",
            targetId: String(request?.userId),
          })
          .toArray();
        if (rows.length === 1) {
          assert.ok(rows[0]?._id.equals(id));
          assert.equal(rows[0]?.details.deletionRequestId, id.toHexString());
        }
        return rows.length;
      }

      await t.test(
        "resumes after a mid-erasure failure and removes every member record",
        async (sub) => {
          const member = await createUser();
          const id = await seedRequest(member);
          const { oid, id: userId, email } = member;
          const related = [
            "account",
            "subscriptions",
            "subscription_freezes",
            "twoFactor",
            "renewal_reminders",
            "sharing_signals",
            "session",
          ];
          for (const collection of related) {
            await db.collection(collection).insertOne({
              userId: oid,
              privateField: email,
              token: randomUUID(),
            });
          }
          const older = await requests.insertOne({
            userId: oid,
            status: "rejected",
            email,
            name: member.name,
            reason: email,
            requestedAt: new Date(0),
          });
          await db
            .collection("weight_history")
            .insertOne({ userId, weightKg: 80, at: new Date() });
          await db.collection("phone_identity_conflicts").insertOne({
            phoneE164: "+905390000000",
            users: [{ userId, email }],
          });
          const customPeriod = await db.collection("subscriptions").insertOne({
            userId: oid,
            sale: { packageId: null, packageName: member.name },
          });
          const payment = await db.collection("payments").insertOne({
            subscriptionId: customPeriod.insertedId,
            packageName: member.name,
            userId,
            note: email,
            amountMinor: 100,
            void: { reason: email },
          });
          await audit.insertMany([
            {
              targetId: userId,
              action: "subscription-created",
              details: {
                custom: true,
                package: member.name,
                subscriptionId: customPeriod.insertedId.toHexString(),
              },
            },
            {
              targetId: userId,
              action: "payment-recorded",
              details: {
                packageName: member.name,
                subscriptionId: customPeriod.insertedId.toHexString(),
              },
            },
          ]);
          const staffSnapshot = await requests.insertOne({
            userId: owner.oid,
            status: "rejected",
            requestedAt: new Date(),
            requestedBy: { id: userId, name: member.name },
          });
          const otp = `email-verification-otp-${email}`;
          await db.collection("verification").insertOne({ identifier: otp });
          await redis.set(`verification:${otp}`, "fixture");
          await redis.set(`og:otp-attempts:${email}`, "1");
          await events.insertMany([
            {
              ...event("member-entry", userId, member.name),
              source: "reception",
              staffReason: email,
            },
            {
              ...event("staff-entry", owner.id),
              actorId: userId,
              actorName: member.name,
            },
          ]);
          for (const action of [
            "member-banned",
            "member-unbanned",
            "account-deletion-requested",
            "payment-voided",
            "gate-opened-by-staff",
            "gate-open-refused",
          ]) {
            await audit.insertOne({
              action,
              actorId: userId,
              actorEmail: email,
              targetId: userId,
              details: action.startsWith("gate-")
                ? { staffReason: email }
                : { reason: email, previousReason: email },
            });
          }
          const redisKeys = ["qr-loc", "qr-block", "fp-churn", "mfa-fail"].map(
            (key) => `og:${key}:${userId}`,
          );
          for (const key of redisKeys) await redis.set(key, email);
          const insideKey = `og:inside:${gymId}`;
          await redis.hSet(insideKey, userId, String(Date.now()));

          const deleteMany = Collection.prototype.deleteMany;
          let injected = false;
          sub.mock.method(
            Collection.prototype,
            "deleteMany",
            function (
              this: Collection,
              ...args: Parameters<typeof deleteMany>
            ) {
              if (this.collectionName === "subscriptions" && !injected) {
                injected = true;
                throw new Error("Injected erasure failure");
              }
              return deleteMany.apply(this, args);
            },
          );

          assert.equal((await approve(id)).status, 500);
          assert.equal(await users.findOne({ _id: oid }), null);
          const pending = await requests.findOne({ _id: id });
          assert.equal(pending?.status, "pending");
          assert.ok(pending.erasureStartedAt instanceof Date);
          assert.equal(pending.email, email);
          assert.equal(await approvalCount(id), 0);
          const page = await call<Page<DeletionRequest>>(
            owner.cookie,
            "GET",
            "/admin/deletion-requests?status=pending",
          );
          assert.equal(
            page.body.items.find((row) => row.id === id.toHexString())
              ?.erasureStartedAt,
            pending.erasureStartedAt.toISOString(),
          );
          const rejected = await reject(id);
          assert.equal(rejected.status, 409);
          assert.equal(rejected.body.code, "DELETION_IN_PROGRESS");

          assert.equal((await approve(id)).status, 200);
          assert.equal((await approve(id)).status, 409);
          assert.equal(await approvalCount(id), 1);
          for (const collection of related) {
            assert.equal(
              await db.collection(collection).countDocuments({ userId: oid }),
              0,
              collection,
            );
          }
          assert.equal(
            await db.collection("weight_history").countDocuments({ userId }),
            0,
          );
          assert.equal(
            await db
              .collection("phone_identity_conflicts")
              .countDocuments({ "users.userId": userId }),
            0,
          );
          assert.equal(await redis.exists(redisKeys), 0);
          assert.equal(await redis.hGet(insideKey, userId), null);
          for (const requestId of [id, older.insertedId]) {
            const row = await requests.findOne({ _id: requestId });
            assert.deepEqual(
              [row?.email, row?.name, row?.reason],
              [null, null, null],
            );
            assert.equal(
              row?.status,
              requestId.equals(id) ? "approved" : "rejected",
            );
          }
          const approved = await requests.findOne({ _id: id });
          assert.deepEqual(
            approved?.erasureStartedAt,
            pending.erasureStartedAt,
          );
          assert.ok(approved?.resolvedAt instanceof Date);
          assert.equal(approved.resolvedBy, owner.id);
          const paid = await db
            .collection("payments")
            .findOne({ _id: payment.insertedId });
          assert.deepEqual(
            [paid?.userId, paid?.note, paid?.void.reason, paid?.amountMinor],
            [null, null, null, 100],
          );
          assert.equal(paid?.packageName, "Custom subscription");
          assert.equal(
            (await requests.findOne({ _id: staffSnapshot.insertedId }))
              ?.requestedBy.name,
            "",
          );
          assert.equal(
            await redis.exists([
              `verification:${otp}`,
              `og:otp-attempts:${email}`,
            ]),
            0,
          );
          assert.equal(
            await db
              .collection("verification")
              .countDocuments({ identifier: otp }),
            0,
          );
          assert.equal(
            (
              await audit.findOne({
                targetId: userId,
                action: "subscription-created",
              })
            )?.details.package,
            "Custom subscription",
          );
          assert.equal(
            (
              await audit.findOne({
                targetId: userId,
                action: "payment-recorded",
              })
            )?.details.packageName,
            "Custom subscription",
          );
          const entry = await events.findOne({ deviceId: "member-entry" });
          assert.deepEqual(
            [entry?.userId, entry?.memberName, entry?.staffReason],
            [null, null, null],
          );
          assert.equal(
            (await events.findOne({ deviceId: "staff-entry" }))?.actorName,
            null,
          );
          assert.equal(
            await audit.countDocuments({
              actorId: userId,
              actorEmail: { $ne: null },
            }),
            0,
          );
          for (const field of ["reason", "previousReason", "staffReason"]) {
            assert.equal(
              await audit.countDocuments({
                targetId: userId,
                [`details.${field}`]: { $exists: true },
              }),
              0,
            );
          }
        },
      );

      await t.test(
        "retries finalization without duplicating a committed approval audit",
        async (sub) => {
          const member = await createUser();
          const id = await seedRequest(member);
          const update = Collection.prototype.updateOne;
          let injected = false;
          sub.mock.method(
            Collection.prototype,
            "updateOne",
            function (this: Collection, ...args: Parameters<typeof update>) {
              const [, operation] = args;
              if (
                this.collectionName === "deletion_requests" &&
                !Array.isArray(operation) &&
                operation.$set?.status === "approved" &&
                !injected
              ) {
                injected = true;
                throw new Error("Injected finalization failure");
              }
              return update.apply(this, args);
            },
          );
          assert.equal((await approve(id)).status, 500);
          assert.equal(
            (await requests.findOne({ _id: id }))?.status,
            "pending",
          );
          assert.equal(await approvalCount(id), 1);
          const retryOwner = await createUser("owner");
          const result = await call(
            retryOwner.cookie,
            "POST",
            `/admin/deletion-requests/${id}/approve`,
          );
          assert.equal(result.status, 200);
          assert.equal(
            (await requests.findOne({ _id: id }))?.resolvedBy,
            owner.id,
          );
          assert.equal(await approvalCount(id), 1);
        },
      );

      await t.test(
        "partial photo failure leaves an irreversible pending request and the account intact",
        async () => {
          const member = await createUser();
          const id = await seedRequest(member);
          const prefix = `profile-photos/${member.id}/`;
          const legacy = "legacy/photo.jpg";
          const sibling = `profile-photos/${member.id}0/other.jpg`;
          await users.updateOne(
            { _id: member.oid },
            { $set: { profilePhotoKey: legacy } },
          );
          const laterKey = prefix + "c.jpg";
          for (const key of [
            legacy,
            sibling,
            prefix + "a.jpg",
            prefix + "b.jpg",
            laterKey,
          ]) {
            objects.add(key);
          }
          pageSize = 1;
          failKey = prefix + "b.jpg";
          try {
            const failed = await approve(id);
            assert.equal(failed.status, 503);
            assert.equal(failed.body.code, "DELETION_CLEANUP_FAILED");
            assert.ok(await users.findOne({ _id: member.oid }));
            const pending = await requests.findOne({ _id: id });
            assert.equal(pending?.status, "pending");
            assert.ok(pending.erasureStartedAt instanceof Date);
            assert.equal((await reject(id)).body.code, "DELETION_IN_PROGRESS");
            assert.deepEqual(
              listCalls
                .filter((call) => call.prefix === prefix)
                .map((call) => call.token),
              [undefined, "1", "2"],
            );
            assert.deepEqual(
              [...objects].sort(),
              [failKey, laterKey, sibling].sort(),
            );
            failKey = undefined;
            assert.equal((await approve(id)).status, 200);
            assert.deepEqual([...objects], [sibling]);
            // No user row or stored key is needed to sweep an orphan.
            objects.add(prefix + "orphan.jpg");
            await deleteUserProfilePhotoForAccountDeletion(member.id);
            assert.deepEqual([...objects], [sibling]);
            await assert.rejects(
              deleteUserProfilePhotoForAccountDeletion(
                "ABCDEF0123456789ABCDEF01",
              ),
              /canonical/,
            );
          } finally {
            pageSize = 500;
            failKey = undefined;
            objects.clear();
          }
        },
      );

      await t.test(
        "replacement durably retries an old public photo without another upload",
        async () => {
          const member = await createUser();
          const previous = `profile-photos/${member.id}/previous.jpg`;
          const unrelated = "profile-photos/someone-else/unrelated.jpg";
          objects.add(previous);
          objects.add(unrelated);
          await users.updateOne(
            { _id: member.oid },
            { $set: { profilePhotoKey: previous } },
          );
          const input = await sharp({
            create: {
              width: 16,
              height: 16,
              channels: 3,
              background: "#cccccc",
            },
          })
            .jpeg()
            .toBuffer();
          failKey = previous;
          const reaper = startProfilePhotoCleanupReaper();
          try {
            await storeUserProfilePhoto(member.id, input, "image/jpeg");
            const user = await users.findOne({ _id: member.oid });
            assert.ok(
              user?.profilePhotoKey && user.profilePhotoKey !== previous,
            );
            assert.deepEqual(user.profilePhotoCleanupKeys, [previous]);
            assert.ok(objects.has(previous));
            assert.equal(await reaper.runOnce(), 0);
            assert.ok(objects.has(previous));
            failKey = undefined;
            assert.equal(await reaper.runOnce(), 1);
            assert.ok(!objects.has(previous));
            assert.ok(objects.has(user.profilePhotoKey));
            assert.ok(objects.has(unrelated));
            assert.equal(await reaper.runOnce(), 0);
          } finally {
            await reaper.stop();
            failKey = undefined;
            objects.clear();
          }
        },
      );

      await t.test(
        "an unresolved upload does not block photo removal and is cleaned up later",
        async () => {
          const member = await createUser();
          const prefix = `profile-photos/${member.id}/`;
          const active = prefix + "current.jpg";
          const pending = prefix + "pending.jpg";
          const intents = db.collection<{
            _id: string;
            userId: string;
            confirmed: boolean;
            createdAt: Date;
          }>("profile_photo_uploads");
          objects.add(active);
          await users.updateOne(
            { _id: member.oid },
            { $set: { profilePhotoKey: active } },
          );
          await intents.insertOne({
            _id: pending,
            userId: member.id,
            confirmed: false,
            createdAt: new Date(),
          });
          const reaper = startProfilePhotoCleanupReaper();
          try {
            assert.equal(
              (await call(member.cookie, "DELETE", "/me/profile-photo")).status,
              200,
            );
            assert.ok(!objects.has(active));
            assert.equal(
              (await users.findOne({ _id: member.oid }))?.profilePhotoKey,
              undefined,
            );

            // The timed-out upload may still land, so its record must survive.
            objects.add(pending);
            await reaper.runOnce();
            assert.ok(await intents.findOne({ _id: pending }));
            const old = new Date(Date.now() - 2 * 60 * 60_000);
            await intents.updateOne(
              { _id: pending },
              { $set: { createdAt: old } },
            );
            failKey = pending;
            await reaper.runOnce();
            assert.ok(await intents.findOne({ _id: pending }));
            failKey = undefined;
            await reaper.runOnce();
            assert.ok(!objects.has(pending));
            assert.equal(await intents.findOne({ _id: pending }), null);

            // A stale record can also name the picture that is in use.
            objects.add(active);
            await users.updateOne(
              { _id: member.oid },
              { $set: { profilePhotoKey: active } },
            );
            await intents.insertOne({
              _id: active,
              userId: member.id,
              confirmed: true,
              createdAt: old,
            });
            await reaper.runOnce();
            assert.ok(objects.has(active));
            assert.equal(await intents.findOne({ _id: active }), null);
          } finally {
            await reaper.stop();
            failKey = undefined;
            objects.clear();
          }
        },
      );

      await t.test(
        "photo removal also removes earlier orphaned keys before reporting success",
        async () => {
          const member = await createUser();
          const prefix = `profile-photos/${member.id}/`;
          const active = prefix + "current.jpg";
          const orphan = prefix + "old.jpg";
          const unrelated = "profile-photos/someone-else/old.jpg";
          for (const key of [active, orphan, unrelated]) objects.add(key);
          await users.updateOne(
            { _id: member.oid },
            { $set: { profilePhotoKey: active } },
          );
          try {
            failKey = orphan;
            const failed = await call(
              member.cookie,
              "DELETE",
              "/me/profile-photo",
            );
            assert.equal(failed.status, 503);
            assert.ok(objects.has(active));
            assert.equal(
              (await users.findOne({ _id: member.oid }))?.profilePhotoKey,
              active,
            );
            failKey = undefined;
            assert.equal(
              (await call(member.cookie, "DELETE", "/me/profile-photo")).status,
              200,
            );
            assert.deepEqual([...objects], [unrelated]);
            assert.equal(
              (await users.findOne({ _id: member.oid }))?.profilePhotoKey,
              undefined,
            );
          } finally {
            failKey = undefined;
            objects.clear();
          }
        },
      );

      await t.test(
        "reject and approve race with one outcome and matching account state",
        async (sub) => {
          const member = await createUser();
          const id = await seedRequest(member);
          const pause = pausePoint();
          const update = Collection.prototype.findOneAndUpdate;
          sub.mock.method(
            Collection.prototype,
            "findOneAndUpdate",
            async function (
              this: Collection,
              ...args: Parameters<typeof update>
            ) {
              const [, operation] = args;
              if (
                this.collectionName === "deletion_requests" &&
                !Array.isArray(operation) &&
                operation.$set?.status === "rejected"
              ) {
                pause.reached.resolve();
                await pause.release.promise;
              }
              return update.apply(this, args);
            },
          );
          const rejecting = reject(id);
          try {
            await Promise.race([
              pause.reached.promise,
              rejecting.then(() =>
                assert.fail("Reject did not reach its decision write"),
              ),
            ]);
            assert.equal((await approve(id)).status, 503);
          } finally {
            pause.release.resolve();
          }
          assert.equal((await rejecting).status, 200);
          assert.ok(await users.findOne({ _id: member.oid }));
          assert.equal(
            (await requests.findOne({ _id: id }))?.status,
            "rejected",
          );
          assert.equal(
            await audit.countDocuments({
              action: "account-deletion-rejected",
              targetId: member.id,
            }),
            1,
          );

          const other = await createUser();
          const otherId = await seedRequest(other);
          const sweep = pausePoint();
          const prefix = `profile-photos/${other.id}/`;
          beforeList.set(prefix, async () => {
            sweep.reached.resolve();
            await sweep.release.promise;
          });
          const approving = approve(otherId);
          try {
            await Promise.race([
              sweep.reached.promise,
              approving.then(() =>
                assert.fail("Approval did not reach photo cleanup"),
              ),
            ]);
            assert.equal(
              (await reject(otherId)).body.code,
              "DELETION_IN_PROGRESS",
            );
          } finally {
            sweep.release.resolve();
            beforeList.delete(prefix);
          }
          assert.equal((await approving).status, 200);
          assert.equal(await users.findOne({ _id: other.oid }), null);
          assert.equal(
            (await requests.findOne({ _id: otherId }))?.status,
            "approved",
          );
        },
      );

      await t.test(
        "blocks promotions while pending and protects a legacy promoted account",
        async () => {
          const member = await createUser();
          const id = await seedRequest(member);
          const rolePath = `/admin/users/${member.id}/role`;
          const denied = await call(owner.cookie, "POST", rolePath, {
            role: "owner",
          });
          assert.equal(denied.status, 409);
          assert.equal(denied.body.code, "DELETION_PENDING");
          assert.equal(
            (await users.findOne({ _id: member.oid }))?.role,
            "member",
          );
          await users.updateOne(
            { _id: member.oid },
            { $set: { role: "owner" } },
          );
          const refused = await approve(id);
          assert.equal(refused.status, 409);
          assert.equal(refused.body.code, "DELETION_MEMBER_ONLY");
          assert.equal(
            (await users.findOne({ _id: member.oid }))?.role,
            "owner",
          );
          assert.equal(
            (await requests.findOne({ _id: id }))?.status,
            "pending",
          );
          assert.equal(
            (await call(member.cookie, "GET", "/me/deletion-request")).status,
            200,
          );
        },
      );

      await t.test(
        "the role write excludes new deletion requests until it settles",
        async (sub) => {
          const member = await createUser();
          const pause = pausePoint();
          const update = Collection.prototype.findOneAndUpdate;
          sub.mock.method(
            Collection.prototype,
            "findOneAndUpdate",
            async function (
              this: Collection,
              ...args: Parameters<typeof update>
            ) {
              const [, operation] = args;
              if (
                this.collectionName === "user" &&
                !Array.isArray(operation) &&
                operation.$set?.role === "staff"
              ) {
                pause.reached.resolve();
                await pause.release.promise;
              }
              return update.apply(this, args);
            },
          );
          const promotion = call(
            owner.cookie,
            "POST",
            `/admin/users/${member.id}/role`,
            { role: "staff" },
          );
          try {
            await Promise.race([
              pause.reached.promise,
              promotion.then(() => assert.fail("Role write was not reached")),
            ]);
            await redis.del(gateUserLifecycleLockKey(member.id));
            assert.equal(
              (await call(member.cookie, "POST", "/me/deletion-request")).body
                .code,
              "SUBSCRIPTION_BUSY",
            );
          } finally {
            pause.release.resolve();
          }
          assert.equal((await promotion).status, 200);
          assert.equal(
            (await call(member.cookie, "POST", "/me/deletion-request")).body
              .code,
            "DELETION_MEMBER_ONLY",
          );
          assert.equal(
            await requests.countDocuments({ userId: member.oid }),
            0,
          );
        },
      );

      await t.test(
        "withdrawal returns not pending once erasure is started",
        async () => {
          const member = await createUser();
          const id = await seedRequest(member);
          await requests.updateOne(
            { _id: id },
            { $set: { erasureStartedAt: new Date() } },
          );
          const result = await call(
            member.cookie,
            "DELETE",
            "/me/deletion-request",
          );
          assert.equal(result.status, 404);
          assert.equal(result.body.code, "DELETION_NOT_PENDING");
          assert.ok(await requests.findOne({ _id: id }));
          assert.equal(
            await audit.countDocuments({
              actorId: member.id,
              action: "account-deletion-cancelled",
            }),
            0,
          );
        },
      );

      await t.test(
        "body metrics in flight finish under the same lock before the sweep",
        async (sub) => {
          const member = await createUser();
          const id = await seedRequest(member);
          const pause = pausePoint();
          const insert = Collection.prototype.insertOne;
          sub.mock.method(
            Collection.prototype,
            "insertOne",
            async function (
              this: Collection,
              ...args: Parameters<typeof insert>
            ) {
              if (
                this.collectionName === "weight_history" &&
                args[0].userId === member.id
              ) {
                pause.reached.resolve();
                await pause.release.promise;
              }
              return insert.apply(this, args);
            },
          );

          const writing = call(member.cookie, "PATCH", "/me/body-metrics", {
            weightKg: 81,
          });
          try {
            await Promise.race([
              pause.reached.promise,
              writing.then(() => assert.fail("No body metrics write")),
            ]);
            assert.equal(
              await redis.exists(gateUserLifecycleLockKey(member.id)),
              1,
            );
            await redis.del(gateUserLifecycleLockKey(member.id));
            const approval = await approve(id);
            assert.equal(approval.body.code, "SUBSCRIPTION_BUSY");
            assert.ok(
              (await users.findOne({ _id: member.oid }))?.lifecycleOperation,
            );
          } finally {
            pause.release.resolve();
          }
          assert.equal((await writing).status, 429);
          assert.equal((await approve(id)).status, 200);
          assert.equal(
            await db
              .collection("weight_history")
              .countDocuments({ userId: member.id }),
            0,
          );
          assert.equal(
            await audit.countDocuments({
              actorId: member.id,
              actorEmail: { $ne: null },
            }),
            0,
          );
        },
      );

      await t.test(
        "a sale holds its durable registration through the insert",
        async (sub) => {
          const member = await createUser();
          const id = await seedRequest(member);
          const saleReady = pausePoint();
          const insert = Collection.prototype.insertOne;
          sub.mock.method(
            Collection.prototype,
            "insertOne",
            async function (
              this: Collection,
              ...args: Parameters<typeof insert>
            ) {
              if (
                this.collectionName === "subscriptions" &&
                member.oid.equals(args[0].userId)
              ) {
                saleReady.reached.resolve();
                await saleReady.release.promise;
              }
              return insert.apply(this, args);
            },
          );
          const selling = call(owner.cookie, "POST", "/admin/subscriptions", {
            userId: member.id,
            gymIds: [gymId.toHexString()],
            requestId: randomUUID(),
            custom: { days: 7, priceMinor: 100 },
            expectedCurrency: "TRY",
            expectedDuration: { unit: "day", value: 7 },
          });
          try {
            await Promise.race([
              saleReady.reached.promise,
              selling.then(() => assert.fail("Sale did not read its target")),
            ]);
            await redis.del(gateUserLifecycleLockKey(member.id));
            assert.equal((await approve(id)).body.code, "SUBSCRIPTION_BUSY");
          } finally {
            saleReady.release.resolve();
          }
          const result = await selling;
          assert.equal(result.status, 200);
          assert.equal((await approve(id)).status, 200);
          assert.equal(
            await db
              .collection("subscriptions")
              .countDocuments({ userId: member.oid }),
            0,
          );
        },
      );

      await t.test(
        "erasure scrubs waiting, processing and dead-letter events in place",
        async () => {
          const member = await createUser();
          const id = await seedRequest(member);
          const live = event("queue-member", member.id);
          const failed = event("dead-member", member.id);
          const inFlight = {
            ...event("processing-member", member.id),
            eventId: new ObjectId().toHexString(),
          };
          const other = JSON.stringify(event("other-member", owner.id));
          await redis.rPush(queue, [
            other,
            JSON.stringify(live),
            "unparseable",
          ]);
          await redis.rPush(dead, [JSON.stringify(failed), other]);
          await redis.lPush(processing, JSON.stringify(inFlight));
          assert.equal((await approve(id)).status, 200);
          const anonymized = {
            userId: null,
            memberName: null,
            staffReason: null,
          };
          const pending = await redis.lRange(queue, 0, -1);
          assert.equal(pending[0], other);
          assert.deepEqual(JSON.parse(pending[1]!), { ...live, ...anonymized });
          assert.equal(pending[2], "unparseable");
          const deadRows = await redis.lRange(dead, 0, -1);
          assert.deepEqual(JSON.parse(deadRows[0]!), {
            ...failed,
            ...anonymized,
          });
          assert.equal(deadRows[1], other);
          assert.deepEqual(JSON.parse((await redis.lIndex(processing, 0))!), {
            ...inFlight,
            ...anonymized,
          });
          await redis.rPop(queue);

          const late = event("late-member", member.id);
          enqueueEntryEvent({
            ...late,
            at: new Date(late.at),
            direction: "out",
            distanceM: 25,
          });
          const published = await until(
            () => redis.lIndex(queue, 0),
            (raw) => raw?.includes("late-member") ?? false,
          );
          assert.equal(JSON.parse(published!).memberName, null);
          assert.equal(JSON.parse(published!).distanceM, null);
          await db.command({
            collMod: "entry_events",
            validator: { deviceId: { $ne: "bad-event" } },
          });
          const invalid = event("bad-event", member.id);
          await redis.lPush(queue, JSON.stringify(invalid));
          const lifecycleKey = gateUserLifecycleLockKey(owner.id);
          await redis.set(lifecycleKey, "held-by-reception", { EX: 30 });
          const consumer = await startEntryEventConsumer();
          try {
            const row = await until(
              () => events.findOne({ deviceId: "late-member" }),
              Boolean,
            );
            assert.equal(
              (await events.findOne({ deviceId: "other-member" }))?.userId,
              owner.id,
            );
            assert.deepEqual([row?.userId, row?.memberName], [null, null]);
            const messages = await until(
              () => redis.lRange(dead, 0, -1),
              (rows) => rows.length === 1,
            );
            const { eventId, ...deadEvent } = JSON.parse(messages[0]!);
            assert.match(eventId, /^[0-9a-f]{24}$/);
            assert.deepEqual(deadEvent, {
              ...invalid,
              ...anonymized,
              autoExitedGymId: null,
            });
            assert.equal(
              (await events.findOne({ _id: new ObjectId(inFlight.eventId) }))
                ?.userId,
              null,
            );
            assert.equal(
              (await events.findOne({ deviceId: "dead-member" }))?.userId,
              null,
            );
          } finally {
            await consumer.stop();
            await redis.del(lifecycleKey);
            await db.command({ collMod: "entry_events", validator: {} });
          }
        },
      );

      await t.test(
        "queue restart deduplicates committed work and acknowledges rewritten events in order",
        async (sub) => {
          await redis.del([queue, processing, dead]);
          const committedId = new ObjectId();
          const committed = event("already-written", owner.id);
          await events.insertOne({
            ...committed,
            _id: committedId,
            at: new Date(committed.at),
          });
          await redis.lPush(
            processing,
            JSON.stringify({
              ...committed,
              eventId: committedId.toHexString(),
            }),
          );
          const replayed = event("dead-retry", owner.id);
          await redis.lPush(dead, JSON.stringify(replayed));
          await redis.lPush(queue, [
            "malformed",
            JSON.stringify(event("waiting", owner.id)),
          ]);
          const seen: string[] = [];
          const original = Collection.prototype.insertOne;
          sub.mock.method(
            Collection.prototype,
            "insertOne",
            async function (
              this: Collection,
              ...args: Parameters<typeof original>
            ) {
              if (this.collectionName === "entry_events") {
                seen.push(String(args[0].deviceId));
                if (args[0].deviceId === replayed.deviceId) {
                  // A scrub can rewrite the Redis value while the insert is in flight.
                  const current = JSON.parse(
                    (await redis.lIndex(processing, 0))!,
                  );
                  assert.match(current.eventId, /^[0-9a-f]{24}$/);
                  await redis.lSet(
                    processing,
                    0,
                    JSON.stringify({ ...current, memberName: null }),
                  );
                }
              }
              return original.apply(this, args);
            },
          );
          const consumer = await startEntryEventConsumer();
          try {
            await until(() => events.findOne({ deviceId: "waiting" }), Boolean);
            await until(
              () => redis.lLen(processing),
              (length) => length === 0,
            );
            assert.deepEqual(seen, [
              "already-written",
              "dead-retry",
              "waiting",
            ]);
            assert.equal(
              await events.countDocuments({ deviceId: "already-written" }),
              1,
            );
            assert.deepEqual(await redis.lRange(dead, 0, -1), [
              JSON.stringify({ undecodableBytes: "malformed".length }),
            ]);
          } finally {
            await consumer.stop();
            await redis.del([queue, processing, dead]);
          }
        },
      );

      await t.test(
        "dead-letter fallback redacts identity when the account lookup fails",
        async (sub) => {
          const member = await createUser();
          const queued = event("database-outage", member.id, member.name);
          const insert = Collection.prototype.insertOne;
          const find = Collection.prototype.findOne;
          const attemptedIds: string[] = [];
          let failedReads = 0;
          sub.mock.method(
            Collection.prototype,
            "insertOne",
            function (this: Collection, ...args: Parameters<typeof insert>) {
              if (
                this.collectionName === "entry_events" &&
                args[0].deviceId === queued.deviceId
              ) {
                attemptedIds.push(String(args[0]._id));
                throw new Error("Injected event write outage");
              }
              return insert.apply(this, args);
            },
          );
          sub.mock.method(
            Collection.prototype,
            "findOne",
            function (this: Collection, ...args: Parameters<typeof find>) {
              const filter = args[0] as Filter<{ _id: ObjectId }> | undefined;
              // The write outage persists as member lookups also become unavailable.
              if (
                attemptedIds.length >= 2 &&
                this.collectionName === "user" &&
                member.oid.equals(filter?._id as ObjectId | undefined)
              ) {
                failedReads++;
                throw new Error("Injected member lookup outage");
              }
              return find.apply(this, args);
            },
          );

          await redis.lPush(queue, JSON.stringify(queued));
          const consumer = await startEntryEventConsumer();
          try {
            const raw = await until(
              () => redis.lIndex(dead, 0),
              (value) =>
                value !== null &&
                JSON.parse(value).deviceId === queued.deviceId,
            );
            const { eventId, ...deadEvent } = JSON.parse(raw!);
            assert.deepEqual(deadEvent, {
              ...queued,
              userId: null,
              memberName: null,
              autoExitedGymId: null,
              staffReason: null,
            });
            assert.equal(attemptedIds.length, 5);
            assert.ok(attemptedIds.every((id) => id === eventId));
            assert.equal(failedReads, 1);
            assert.equal(
              await events.countDocuments({ deviceId: queued.deviceId }),
              0,
            );
          } finally {
            await consumer.stop();
          }
        },
      );

      await t.test(
        "auth publishes the updated user and preserves session references until cache cleanup succeeds",
        async (sub) => {
          const member = await createUser();
          const id = await seedRequest(member);
          const headers = new Headers({ cookie: member.cookie });
          const current = await auth.api.getSession({ headers });
          assert.ok(current);
          const token = current.session.token;
          const pause = pausePoint();
          const evalScript = redis.eval.bind(redis);
          sub.mock.method(
            redis,
            "eval",
            async (...args: Parameters<typeof evalScript>) => {
              if (
                args[1]?.keys?.[0] === token &&
                args[1]?.keys?.[1] === erasedUsersKey
              ) {
                pause.reached.resolve();
                await pause.release.promise;
              }
              return evalScript(...args);
            },
          );
          const updating = auth.api.updateUser({
            headers,
            body: { name: "Updated deletion fixture" },
          });
          try {
            await Promise.race([
              pause.reached.promise,
              updating.then(() =>
                assert.fail("Auth cache publication was not reached"),
              ),
            ]);
            await redis.del(gateUserLifecycleLockKey(member.id));
            assert.equal((await approve(id)).body.code, "SUBSCRIPTION_BUSY");
          } finally {
            pause.release.resolve();
          }
          await updating;
          const cached = JSON.parse((await redis.get(token))!);
          assert.equal(cached.user.name, "Updated deletion fixture");

          const del = redis.del.bind(redis);
          let fail = true;
          sub.mock.method(
            redis,
            "del",
            async (...args: Parameters<typeof del>) => {
              if (fail && Array.isArray(args[0]) && args[0].includes(token)) {
                fail = false;
                throw new Error("Injected session cache failure");
              }
              return del(...args);
            },
          );
          assert.equal((await approve(id)).status, 500);
          assert.ok(await redis.get(token));
          assert.ok(await db.collection("session").findOne({ token }));
          assert.equal((await approve(id)).status, 200);
          assert.equal(await redis.get(token), null);
          assert.equal(await db.collection("session").findOne({ token }), null);
          assert.equal(await auth.api.getSession({ headers }), null);
        },
      );

      await t.test(
        "request creation keeps both self-service and staff snapshots behind the claim",
        async () => {
          const member = await createUser();
          const pending = await seedRequest(member);
          const key = `profile-photos/${member.id}/temporary.jpg`;
          objects.add(key);
          failKey = key;
          try {
            assert.equal(
              (await approve(pending)).body.code,
              "DELETION_CLEANUP_FAILED",
            );
            assert.equal(
              (await call(member.cookie, "POST", "/me/deletion-request"))
                .status,
              401,
            );
            assert.equal(
              (
                await call(
                  owner.cookie,
                  "POST",
                  `/admin/users/${member.id}/deletion-request`,
                  {
                    reason: "A request with an administrative reason",
                  },
                )
              ).status,
              404,
            );
            assert.equal(
              await requests.countDocuments({ userId: member.oid }),
              1,
            );
            assert.equal(
              await audit.countDocuments({
                targetId: member.id,
                action: "account-deletion-requested",
              }),
              0,
            );
          } finally {
            failKey = undefined;
            objects.delete(key);
          }
          assert.equal((await approve(pending)).status, 200);
        },
      );

      await t.test(
        "payment and freeze writes stay registered until their inserts settle",
        async (sub) => {
          const member = await createUser();
          const id = await seedRequest(member);
          const period = await db.collection("subscriptions").insertOne({
            userId: member.oid,
            gymIds: [gymId],
            startsAt: new Date(Date.now() - 60000),
            endsAt: new Date(Date.now() + 86400000),
            sale: {
              packageId: null,
              packageName: member.name,
              priceMinor: 1000,
              currency: "TRY",
            },
          });
          await db.collection<{ _id: string }>("settings").updateOne(
            { _id: "chain" },
            {
              $set: {
                freeze: {
                  enabled: true,
                  memberSelfService: true,
                  maxPerYear: 3,
                  maxDays: 5,
                },
              },
            },
            { upsert: true },
          );
          const insert = Collection.prototype.insertOne;
          const pauses = new Map([
            ["payments", pausePoint()],
            ["subscription_freezes", pausePoint()],
          ]);
          sub.mock.method(
            Collection.prototype,
            "insertOne",
            async function (
              this: Collection,
              ...args: Parameters<typeof insert>
            ) {
              const pause = pauses.get(this.collectionName);
              if (pause) {
                pause.reached.resolve();
                await pause.release.promise;
              }
              return insert.apply(this, args);
            },
          );
          const submissions = [
            {
              collection: "payments",
              submit: () =>
                call(
                  owner.cookie,
                  "POST",
                  `/admin/subscriptions/${period.insertedId}/payments`,
                  {
                    gymId: gymId.toHexString(),
                    amountMinor: 100,
                    method: "cash",
                    requestId: randomUUID(),
                  },
                ),
            },
            {
              collection: "subscription_freezes",
              submit: () =>
                call(owner.cookie, "POST", `/admin/users/${member.id}/freeze`),
            },
          ];
          for (const { collection, submit } of submissions) {
            const pause = pauses.get(collection)!;
            const request = submit();
            try {
              await Promise.race([
                pause.reached.promise,
                request.then(() => assert.fail(`No insert in ${collection}`)),
              ]);
              await redis.del(gateUserLifecycleLockKey(member.id));
              assert.equal((await approve(id)).body.code, "SUBSCRIPTION_BUSY");
            } finally {
              pause.release.resolve();
            }
            assert.equal((await request).status, 200);
          }
          const paymentBefore = await db
            .collection("payments")
            .findOne({ subscriptionId: period.insertedId });
          assert.ok(paymentBefore);
          const auditPause = pausePoint();
          const update = Collection.prototype.updateOne;
          sub.mock.method(
            Collection.prototype,
            "updateOne",
            async function (
              this: Collection,
              ...args: Parameters<typeof update>
            ) {
              const change = args[1] as {
                $setOnInsert?: { action?: string };
              };
              if (
                this.collectionName === "audit_logs" &&
                change.$setOnInsert?.action === "payment-voided"
              ) {
                auditPause.reached.resolve();
                await auditPause.release.promise;
              }
              return update.apply(this, args);
            },
          );
          const voiding = call(
            owner.cookie,
            "POST",
            `/admin/payments/${paymentBefore._id}/void`,
            { reason: "Fixture correction" },
          );
          try {
            await Promise.race([
              auditPause.reached.promise,
              voiding.then(() => assert.fail("Void audit was not reached")),
            ]);
            // Drop both leases: only the registration may block the approval.
            await redis.del([
              gateUserLifecycleLockKey(member.id),
              subscriptionUserLockKey(member.id),
            ]);
            assert.equal((await approve(id)).body.code, "SUBSCRIPTION_BUSY");
          } finally {
            auditPause.release.resolve();
          }
          assert.equal((await voiding).status, 200);
          assert.equal((await approve(id)).status, 200);
          assert.equal(
            await db
              .collection("subscription_freezes")
              .countDocuments({ userId: member.oid }),
            0,
          );
          const payment = await db
            .collection("payments")
            .findOne({ subscriptionId: period.insertedId });
          assert.equal(payment?.userId, null);
          assert.equal(payment?.packageName, "Custom subscription");
          assert.equal(payment?.void.reason, null);
          assert.equal(
            (
              await audit.findOne({
                targetId: member.id,
                action: "payment-voided",
              })
            )?.details.reason,
            undefined,
          );
        },
      );

      await t.test(
        "a retained ban audit stays inside the member operation",
        async (sub) => {
          const member = await createUser();
          const id = await seedRequest(member);
          const pause = pausePoint();
          const insert = Collection.prototype.insertOne;
          sub.mock.method(
            Collection.prototype,
            "insertOne",
            async function (
              this: Collection,
              ...args: Parameters<typeof insert>
            ) {
              if (
                this.collectionName === "audit_logs" &&
                args[0].action === "member-banned" &&
                args[0].targetId === member.id
              ) {
                pause.reached.resolve();
                await pause.release.promise;
              }
              return insert.apply(this, args);
            },
          );
          const banning = call(
            owner.cookie,
            "POST",
            `/admin/users/${member.id}/ban`,
            { reason: "Fixture ban reason" },
          );
          try {
            await Promise.race([
              pause.reached.promise,
              banning.then(() => assert.fail("Ban audit was not reached")),
            ]);
            assert.equal((await approve(id)).body.code, "SUBSCRIPTION_BUSY");
          } finally {
            pause.release.resolve();
          }
          assert.equal((await banning).status, 200);
          assert.equal((await approve(id)).status, 200);
          assert.deepEqual(
            (
              await audit.findOne({
                targetId: member.id,
                action: "member-banned",
              })
            )?.details,
            {},
          );
        },
      );

      await t.test(
        "a reminder rechecks the member and period before recording",
        async () => {
          const member = await createUser();
          const id = await seedRequest(member);
          const now = new Date();
          const period = await db.collection("subscriptions").insertOne({
            userId: member.oid,
            gymIds: [gymId],
            startsAt: now,
            endsAt: new Date(now.getTime() + 86400000),
          });
          assert.equal((await approve(id)).status, 200);
          assert.deepEqual(
            await sendRenewalReminder({
              userId: member.oid,
              subscriptionId: period.insertedId,
              gymId: gymId.toHexString(),
              gymName: "Deletion gym",
              thresholdDays: 2,
              automatic: true,
              sentBy: null,
              now,
            }),
            { status: "not-found" },
          );
          assert.equal(
            await db
              .collection("renewal_reminders")
              .countDocuments({ userId: member.oid }),
            0,
          );
        },
      );

      await t.test(
        "QR entry observes the claim and QR exit still reaches passage checks",
        async () => {
          const member = await createUser();
          const id = await seedRequest(member);
          await users.updateOne(
            { _id: member.oid },
            { $set: { erasureRequestId: id } },
          );
          const device = await db.collection("devices").insertOne({
            name: "Fixture gate",
            gymId: gymId.toHexString(),
            direction: "both",
          });
          const deviceId = device.insertedId.toHexString();
          const entry = await call(member.cookie, "POST", "/me/gate-scan", {
            qr: sidedGateQrContent(deviceId, "in"),
          });
          const exit = await call(member.cookie, "POST", "/me/gate-scan", {
            qr: sidedGateQrContent(deviceId, "out"),
          });
          assert.equal(entry.body.code, "AUTH_REQUIRED");
          assert.equal(exit.body.code, "NOT_INSIDE");
        },
      );

      await t.test(
        "phone conflict reconciliation keeps concurrent removals and normalizes the survivor",
        async () => {
          const [first, second, survivor] = await Promise.all([
            createUser(),
            createUser(),
            createUser(),
          ]);
          assert.ok(first && second && survivor);
          const phoneE164 = "+905391000000";
          const conflicts = db.collection<{
            _id: string;
            phoneE164: string;
            active: boolean;
            users: Array<{ userId: string; email: string }>;
          }>("phone_identity_conflicts");
          await conflicts.insertOne({
            _id: phoneE164,
            phoneE164,
            active: true,
            users: [first, second, survivor].map((member) => ({
              userId: member.id,
              email: member.email,
            })),
          });
          await users.updateOne(
            { _id: survivor.oid },
            { $set: { phone: phoneE164 }, $unset: { phoneE164: "" } },
          );
          await Promise.all([
            reconcilePhoneConflictsAfterUserChange(first.id),
            reconcilePhoneConflictsAfterUserChange(second.id),
          ]);
          assert.equal(await conflicts.findOne({ _id: phoneE164 }), null);
          assert.equal(
            (await users.findOne({ _id: survivor.oid }))?.phoneE164,
            phoneE164,
          );
        },
      );

      await t.test(
        "a photo upload with an unknown outcome keeps erasure pending until the object is reconciled",
        async () => {
          const member = await createUser();
          const id = await seedRequest(member);
          let putKey = "";
          beforePut = async (key) => {
            putKey = key;
            throw new Error("Injected lost PUT response");
          };
          const input = await sharp({
            create: {
              width: 16,
              height: 16,
              channels: 3,
              background: "#cccccc",
            },
          })
            .jpeg()
            .toBuffer();
          try {
            await assert.rejects(
              storeUserProfilePhoto(member.id, input, "image/jpeg"),
              /lost PUT response/,
            );
            assert.ok(
              await db
                .collection<{ _id: string }>("profile_photo_uploads")
                .findOne({ _id: putKey }),
            );
            assert.equal(
              (await approve(id)).body.code,
              "DELETION_CLEANUP_FAILED",
            );
            assert.ok((await requests.findOne({ _id: id }))?.erasureStartedAt);
            objects.add(putKey);
            assert.equal((await approve(id)).status, 200);
            assert.ok(!objects.has(putKey));
            assert.equal(
              await db
                .collection("profile_photo_uploads")
                .countDocuments({ userId: member.id }),
              0,
            );
          } finally {
            beforePut = undefined;
            objects.delete(putKey);
          }
        },
      );

      await t.test(
        "a photo upload that never produced an object stops blocking erasure",
        async () => {
          const member = await createUser();
          const id = await seedRequest(member);
          const intents = db.collection<{
            _id: string;
            userId: string;
            confirmed: boolean;
            createdAt: Date;
          }>("profile_photo_uploads");
          const key = `profile-photos/${member.id}/lost.jpg`;
          await intents.insertOne({
            _id: key,
            userId: member.id,
            confirmed: false,
            createdAt: new Date(),
          });
          assert.equal(
            (await approve(id)).body.code,
            "DELETION_CLEANUP_FAILED",
          );
          await intents.updateOne(
            { _id: key },
            { $set: { createdAt: new Date(Date.now() - 2 * 60 * 60_000) } },
          );
          assert.equal((await approve(id)).status, 200);
          assert.equal(await intents.countDocuments({ userId: member.id }), 0);
        },
      );

      await t.test(
        "an abandoned write registration does not lock the account forever",
        async () => {
          const lifecycle = await import("../../src/core/accountLifecycle.js");
          const member = await createUser();
          const abandon = (at: Date) =>
            users.updateOne(
              { _id: member.oid },
              {
                $set: {
                  lifecycleOperation: "abandoned",
                  lifecycleOperationAt: at,
                },
              },
            );
          const mutate = () =>
            lifecycle.withAccountMutation(member.id, async () => "done");

          await abandon(new Date());
          await assert.rejects(mutate(), {
            name: "SubscriptionLockTimeoutError",
          });
          await abandon(
            new Date(Date.now() - lifecycle.ACCOUNT_OPERATION_STALE_MS - 1000),
          );
          assert.equal(await mutate(), "done");
          assert.equal(
            (await users.findOne({ _id: member.oid }))?.lifecycleOperation,
            undefined,
          );

          // A writer still running here is never treated as abandoned.
          await lifecycle.withAccountMutation(member.id, async () => {
            await users.updateOne(
              { _id: member.oid },
              { $set: { lifecycleOperationAt: new Date(0) } },
            );
            assert.equal(
              await users.countDocuments({
                _id: member.oid,
                ...lifecycle.noActiveAccountOperation(),
              }),
              0,
            );
          });

          // A restart releases a recent registration at once.
          await abandon(new Date());
          await lifecycle.clearAbandonedAccountOperations();
          assert.equal(await mutate(), "done");
        },
      );

      await t.test(
        "an abandoned event registration stops blocking erasure",
        async (sub) => {
          const lifecycle = await import("../../src/core/accountLifecycle.js");
          const member = await createUser();
          const id = await seedRequest(member);
          const write = (work: () => Promise<void>) =>
            lifecycle.withAccountEventWrite(member.oid, new ObjectId(), work);
          await assert.rejects(
            write(() => Promise.reject(new MongoNetworkError("lost"))),
            MongoNetworkError,
          );
          assert.equal((await approve(id)).body.code, "SUBSCRIPTION_BUSY");

          const now = Date.now;
          sub.mock.method(
            Date,
            "now",
            () => now() + lifecycle.ACCOUNT_OPERATION_STALE_MS + 1000,
          );
          await write(async () => {
            assert.equal((await approve(id)).body.code, "SUBSCRIPTION_BUSY");
          });
          assert.equal((await approve(id)).status, 200);
        },
      );

      await t.test(
        "a failed registration refresh keeps the original error and the outer registration",
        async (sub) => {
          const { withAccountMutation } =
            await import("../../src/core/accountLifecycle.js");
          const member = await createUser();
          const staff = await createUser("staff");
          const update = Collection.prototype.updateOne;
          sub.mock.method(
            Collection.prototype,
            "updateOne",
            async function (
              this: Collection,
              ...args: Parameters<typeof update>
            ) {
              const change = args[1] as {
                $set?: { lifecycleOperationAt?: Date };
              };
              if (
                staff.oid.equals(args[0]._id as ObjectId) &&
                change.$set?.lifecycleOperationAt
              )
                throw new Error("Injected refresh failure");
              return update.apply(this, args);
            },
          );
          await assert.rejects(
            withAccountMutation(member.id, () =>
              withAccountMutation(staff.id, () =>
                Promise.reject(new MongoNetworkError("lost")),
              ),
            ),
            MongoNetworkError,
          );
          assert.ok(
            (await users.findOne({ _id: member.oid }))?.lifecycleOperation,
          );
        },
      );

      await t.test(
        "erasure clears a custom label whose period an interrupted cancellation removes",
        async () => {
          const member = await createUser();
          const id = await seedRequest(member);
          const label = "Private label";
          const day = 86_400_000;
          const { insertedId } = await db
            .collection("subscriptions")
            .insertOne({
              userId: member.oid,
              gymIds: [gymId],
              startsAt: new Date(Date.now() + day),
              endsAt: new Date(Date.now() + 2 * day),
              sale: { packageId: null, packageName: label, priceMinor: 100 },
              cancellation: {
                actorId: owner.id,
                auditRows: [{ gymId: gymId.toHexString(), id: new ObjectId() }],
                shifts: [],
              },
            });
          // Recorded before payments carried packageId, and never audited as custom.
          const payment = await db.collection("payments").insertOne({
            userId: member.id,
            subscriptionId: insertedId,
            requestId: randomUUID(),
            packageName: label,
            amountMinor: 100,
            void: { at: new Date(), by: owner.id, reason: "Mistake" },
          });
          const recorded = await audit.insertOne({
            action: "payment-recorded",
            targetId: member.id,
            details: {
              subscriptionId: insertedId.toHexString(),
              packageName: label,
            },
          });
          assert.equal((await approve(id)).status, 200);
          const row = await db
            .collection("payments")
            .findOne({ _id: payment.insertedId });
          assert.equal(row?.userId, null);
          assert.equal(row?.packageName, "Custom subscription");
          assert.equal(
            (await audit.findOne({ _id: recorded.insertedId }))?.details
              .packageName,
            "Custom subscription",
          );
        },
      );

      await t.test("a sale audit stores the canonical member id", async () => {
        const member = await createUser();
        const sold = await call(owner.cookie, "POST", "/admin/subscriptions", {
          userId: member.id.toUpperCase(),
          gymIds: [gymId.toHexString()],
          requestId: randomUUID(),
          custom: { days: 7, priceMinor: 100 },
          expectedCurrency: "TRY",
          expectedDuration: { unit: "day", value: 7 },
        });
        assert.equal(sold.status, 200);
        assert.equal(
          await audit.countDocuments({
            action: "subscription-created",
            targetId: member.id,
          }),
          1,
        );
      });

      await t.test(
        "scrubbing spans batches while retaining unrelated event order",
        async () => {
          const member = await createUser();
          const id = await seedRequest(member);
          await redis.del([queue, processing, dead]);
          const backlog = Array.from({ length: 330 }, (_, index) =>
            event(String(index), index % 2 ? owner.id : member.id),
          );
          await redis.rPush(
            queue,
            backlog.map((row) => JSON.stringify(row)),
          );
          assert.equal((await approve(id)).status, 200);
          const rows = (await redis.lRange(queue, 0, -1)).map((raw) =>
            JSON.parse(raw),
          );
          assert.equal(rows.length, backlog.length);
          for (const [index, row] of rows.entries()) {
            assert.equal(row.deviceId, String(index));
            assert.equal(row.userId, index % 2 ? owner.id : null);
          }
          await redis.del(queue);
        },
      );

      await t.test(
        "pending status takes precedence and an interrupted rejection audit can be retried",
        async (sub) => {
          const member = await createUser();
          const id = await seedRequest(member);
          await requests.updateOne(
            { _id: id },
            { $set: { requestedAt: new Date(0) } },
          );
          await requests.insertOne({
            userId: member.oid,
            status: "rejected",
            requestedAt: new Date(),
          });
          const state = await call<{ status: string }>(
            member.cookie,
            "GET",
            "/me/deletion-request",
          );
          assert.equal(state.body.status, "pending");

          const update = Collection.prototype.updateOne;
          let failed = false;
          sub.mock.method(
            Collection.prototype,
            "updateOne",
            function (this: Collection, ...args: Parameters<typeof update>) {
              const [, operation] = args;
              if (
                !failed &&
                this.collectionName === "audit_logs" &&
                !Array.isArray(operation) &&
                operation.$setOnInsert?.action === "account-deletion-rejected"
              ) {
                failed = true;
                throw new Error("Injected rejection audit failure");
              }
              return update.apply(this, args);
            },
          );
          assert.equal((await reject(id)).status, 500);
          assert.ok(
            (await requests.findOne({ _id: id }))?.rejectionAuditPending,
          );
          assert.equal((await reject(id)).status, 200);
          assert.equal((await audit.findOne({ _id: id }))?.actorId, owner.id);
          assert.equal(
            await audit.countDocuments({
              targetId: member.id,
              action: "account-deletion-rejected",
            }),
            1,
          );
        },
      );

      await t.test(
        "approval redacts a previously detached payment with a proven custom sale",
        async () => {
          const member = await createUser();
          const requestId = await seedRequest(member);
          const saleId = new ObjectId();
          const payments = db.collection("payments");
          const { insertedId } = await payments.insertOne({
            userId: null,
            subscriptionId: saleId,
            requestId: randomUUID(),
            packageName: "Private legacy label",
            amountMinor: 8_000,
          });
          await audit.insertOne({
            targetId: member.id.toUpperCase(),
            action: "subscription-created",
            details: { subscriptionId: saleId.toHexString(), packageId: null },
          });
          assert.equal((await approve(requestId)).status, 200);
          const retained = await payments.findOne({ _id: insertedId });
          assert.equal(retained?.packageName, "Custom subscription");
          assert.equal(retained?.userId, null);
          assert.equal(retained?.amountMinor, 8_000);
        },
      );

      await t.test(
        "startup minimization preserves catalog and active records while repairing legacy detachments",
        async () => {
          const member = await createUser();
          const customSale = new ObjectId();
          const catalogSale = new ObjectId();
          const unknownSale = new ObjectId();
          const documentedCustomSale = new ObjectId();
          const payments = db.collection("payments");
          const sale = {
            userId: null,
            amountMinor: 6_000,
          };
          const paid = await payments.insertMany([
            {
              ...sale,
              subscriptionId: customSale,
              packageName: "Private custom label",
              requestId: randomUUID(),
            },
            {
              ...sale,
              subscriptionId: catalogSale,
              packageName: "Catalog label",
              requestId: randomUUID(),
            },
            {
              ...sale,
              subscriptionId: unknownSale,
              packageName: "Historical label",
              requestId: randomUUID(),
            },
            {
              ...sale,
              userId: member.id,
              subscriptionId: customSale,
              packageName: "Active member label",
              requestId: randomUUID(),
            },
            {
              ...sale,
              subscriptionId: documentedCustomSale,
              packageId: null,
              packageName: "Directly proven custom label",
              requestId: randomUUID(),
            },
            {
              ...sale,
              subscriptionId: documentedCustomSale,
              packageId: new ObjectId(),
              packageName: "Proven catalog label",
              requestId: randomUUID(),
            },
          ]);
          await audit.insertMany([
            {
              targetId: member.id,
              action: "subscription-created",
              details: {
                subscriptionId: customSale.toHexString(),
                custom: true,
              },
            },
            {
              targetId: member.id,
              action: "subscription-created",
              details: {
                subscriptionId: catalogSale.toHexString(),
                custom: false,
                packageId: new ObjectId().toHexString(),
              },
            },
          ]);
          const passage = {
            gymId: gymId.toHexString(),
            distanceM: 37,
            autoExitedGymId: gymId.toHexString(),
            allowed: true,
            staffReason: "Legacy reason",
          };
          const logged = await events.insertMany([
            { ...passage, userId: null, memberName: null },
            { ...passage, userId: member.id, memberName: member.name },
            { ...passage, memberName: null },
          ]);
          await redactLegacyDetachedData();
          await redactLegacyDetachedData();
          const labels = [
            "Custom subscription",
            "Catalog label",
            "Historical label",
            "Active member label",
            "Custom subscription",
            "Proven catalog label",
          ];
          for (const [index, packageName] of labels.entries()) {
            const row = await payments.findOne({
              _id: paid.insertedIds[index],
            });
            assert.equal(row?.packageName, packageName);
            assert.equal(row?.amountMinor, 6_000);
          }
          const detached = await events.findOne({ _id: logged.insertedIds[0] });
          assert.equal(detached?.distanceM, null);
          assert.equal(detached?.autoExitedGymId, null);
          assert.equal(detached?.staffReason, null);
          assert.equal(detached?.gymId, gymId.toHexString());
          assert.equal(detached?.allowed, true);
          for (const index of [1, 2]) {
            const row = await events.findOne({
              _id: logged.insertedIds[index],
            });
            assert.equal(row?.distanceM, 37);
            assert.equal(row?.staffReason, "Legacy reason");
          }
        },
      );

      await t.test(
        "startup repair reopens cleared approvals and transfers cleanup to a pending request",
        async () => {
          const intact = await createUser();
          const duplicate = await createUser();
          const pending = await seedRequest(duplicate);
          const resolvedAt = new Date("2025-12-05T12:00:00Z");
          const legacy = {
            status: "approved",
            requestedAt: new Date(0),
            resolvedAt,
            resolvedBy: owner.id,
            email: intact.email,
          };
          const fixtures = await requests.insertMany([
            { ...legacy, userId: intact.oid },
            { ...legacy, userId: new ObjectId() },
            { ...legacy, userId: duplicate.oid },
            { ...legacy, userId: new ObjectId(), email: null },
          ]);
          await db
            .collection<{ _id: string }>("migration_markers")
            .insertOne({ _id: "resume-legacy-account-deletions" });
          const clearedId = fixtures.insertedIds[3]!;
          const legacyCleared = await requests.findOne({ _id: clearedId });
          assert.ok(legacyCleared);
          await audit.insertOne({
            action: "account-deletion-approved",
            targetId: String(legacyCleared.userId),
            actorId: owner.id,
            actorEmail: owner.email,
            at: resolvedAt,
          });
          await resumeLegacyAccountDeletions();
          for (const [index, started] of [null, resolvedAt].entries()) {
            const row = await requests.findOne({
              _id: fixtures.insertedIds[index],
            });
            assert.equal(row?.status, "pending");
            assert.deepEqual(row.erasureStartedAt, started);
            assert.equal(row.resolvedAt, undefined);
            assert.equal(row.resolvedBy, undefined);
          }
          assert.equal(
            (await requests.findOne({ _id: pending }))?.status,
            "pending",
          );
          const transferred = await requests.findOne({
            _id: fixtures.insertedIds[2],
          });
          assert.ok(transferred?.legacyCleanupTransferredTo.equals(pending));
          assert.equal(
            (await reject(pending)).body.code,
            "DELETION_IN_PROGRESS",
          );
          assert.equal(
            (await requests.findOne({ _id: fixtures.insertedIds[3] }))?.status,
            "pending",
          );
          await resumeLegacyAccountDeletions();
          assert.equal((await approve(pending)).status, 200);
          assert.equal(await approvalCount(pending), 1);
          assert.equal((await approve(clearedId)).status, 200);
          assert.equal(await approvalCount(clearedId), 1);
        },
      );
    } finally {
      if (server.listening) {
        server.close();
        await once(server, "close");
      }
      try {
        if (redis.isReady) {
          for (const userId of createdUserIds) await revokeUserSessions(userId);
          if (createdUserIds.length)
            await redis.sRem(erasedUsersKey, createdUserIds);
          await redis.del([
            queue,
            dead,
            processing,
            `${queue}:scrubbing`,
            `${dead}:scrubbing`,
            ...signupKeys,
            `og:inside:${gymId}`,
            ...createdUserIds.map((id) => `og:rl:body-metrics:${id}`),
            ...createdUserIds.map((id) => `og:rl:profile-photo:${id}`),
          ]);
        }
        await db.dropDatabase();
      } finally {
        if (redis.isOpen) await redis.quit();
        await mongoClient.close();
      }
    }
  },
);
