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
  S3Client,
} from "@aws-sdk/client-s3";
import { Collection, ObjectId, type Filter } from "mongodb";
import type { ErrorRequestHandler } from "express";
import type { ApiErrorResponse, DeletionRequest, Page } from "@opengym/shared";

const mongoUri = process.env.TEST_MONGODB_URI;
const redisUri = process.env.TEST_REDIS_URL;
const queue = "og:entry-events";
const dead = "og:entry-events:dead";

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
      { deletionRequestRouter },
      { gateUserLifecycleLockKey },
      { startEntryEventConsumer },
      { deleteUserProfilePhotoForAccountDeletion },
      { resumeLegacyAccountDeletions },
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
      import("../../src/features/me/deletionRequestRouter.js"),
      import("../../src/features/gate/locks.js"),
      import("../../src/features/gate/eventQueue.js"),
      import("../../src/features/profilePhoto/profilePhoto.js"),
      import("../../src/repairs/resumeLegacyAccountDeletions.js"),
    ]);

    const app = express();
    app.use(express.json());
    app.use(
      "/admin",
      deletionRequestsRouter,
      membersRouter,
      subscriptionsRouter,
    );
    app.use("/me", bodyRouter, deletionRequestRouter);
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
      await redis.del([queue, dead]);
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
      const approvalCount = (id: ObjectId) =>
        audit.countDocuments({
          action: "account-deletion-approved",
          "details.deletionRequestId": id.toHexString(),
        });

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
          const payment = await db.collection("payments").insertOne({
            userId,
            note: email,
            amountMinor: 100,
            void: { reason: email },
          });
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
          assert.equal((await approve(id)).status, 200);
          assert.equal(await approvalCount(id), 1);
        },
      );

      await t.test(
        "partial photo failure leaves a withdrawable request and the account intact",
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
            assert.equal(pending.erasureStartedAt ?? null, null);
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
            assert.equal((await approve(id)).status, 200);
          } finally {
            pause.release.resolve();
          }
          assert.equal((await rejecting).status, 409);
          assert.equal(await users.findOne({ _id: member.oid }), null);
          assert.equal(
            (await requests.findOne({ _id: id }))?.status,
            "approved",
          );
          assert.equal(
            await audit.countDocuments({
              action: "account-deletion-rejected",
              targetId: member.id,
            }),
            0,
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
            assert.equal((await reject(otherId)).status, 200);
          } finally {
            sweep.release.resolve();
            beforeList.delete(prefix);
          }
          assert.equal((await approving).status, 409);
          assert.ok(await users.findOne({ _id: other.oid }));
          assert.equal(
            (await requests.findOne({ _id: otherId }))?.status,
            "rejected",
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
          const update = Collection.prototype.updateOne;
          sub.mock.method(
            Collection.prototype,
            "updateOne",
            async function (
              this: Collection,
              ...args: Parameters<typeof update>
            ) {
              const result = await update.apply(this, args);
              const [, operation] = args;
              if (
                this.collectionName === "user" &&
                !Array.isArray(operation) &&
                operation.$set?.weightKg === 81
              ) {
                pause.reached.resolve();
                await pause.release.promise;
              }
              return result;
            },
          );

          const writing = call(member.cookie, "PATCH", "/me/body-metrics", {
            weightKg: 81,
          });
          let approving: ReturnType<typeof approve> | undefined;
          try {
            await Promise.race([
              pause.reached.promise,
              writing.then(() => assert.fail("No body metrics write")),
            ]);
            assert.equal(
              await redis.exists(gateUserLifecycleLockKey(member.id)),
              1,
            );
            approving = approve(id);
          } finally {
            pause.release.resolve();
          }
          assert.equal((await writing).status, 200);
          assert.equal((await approving).status, 200);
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
        "sale re-checks the user after a racing erasure",
        async (sub) => {
          const member = await createUser();
          const id = await seedRequest(member);
          const saleReady = pausePoint();
          const find = Collection.prototype.findOne;
          sub.mock.method(
            Collection.prototype,
            "findOne",
            async function (
              this: Collection,
              ...args: Parameters<typeof find>
            ) {
              const result = await find.apply(this, args);
              if (
                this.collectionName === "user" &&
                result &&
                member.oid.equals((result as { _id: ObjectId })._id) &&
                !args[1]
              ) {
                saleReady.reached.resolve();
                await saleReady.release.promise;
              }
              return result;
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
            assert.equal((await approve(id)).status, 200);
          } finally {
            saleReady.release.resolve();
          }
          const result = await selling;
          assert.equal(result.status, 404);
          assert.equal(result.body.code, "USER_NOT_FOUND");
          assert.equal(
            await db
              .collection("subscriptions")
              .countDocuments({ userId: member.oid }),
            0,
          );
        },
      );

      await t.test(
        "post-insert existence check retries without reinserting the event",
        async (sub) => {
          const member = await createUser();
          const insert = Collection.prototype.insertOne;
          const find = Collection.prototype.findOne;
          let failCheck = false;
          sub.mock.method(
            Collection.prototype,
            "insertOne",
            async function (
              this: Collection,
              ...args: Parameters<typeof insert>
            ) {
              const result = await insert.apply(this, args);
              if (
                this.collectionName === "entry_events" &&
                args[0].deviceId === "post-check"
              ) {
                await users.deleteOne({ _id: member.oid });
                failCheck = true;
              }
              return result;
            },
          );
          sub.mock.method(
            Collection.prototype,
            "findOne",
            function (this: Collection, ...args: Parameters<typeof find>) {
              if (
                failCheck &&
                this.collectionName === "user" &&
                member.oid.equals(
                  (args[0] as Filter<{ _id: ObjectId }> | undefined)?._id as
                    ObjectId | undefined,
                )
              ) {
                failCheck = false;
                throw new Error("Injected post-insert check failure");
              }
              return find.apply(this, args);
            },
          );
          await redis.lPush(
            queue,
            JSON.stringify(event("post-check", member.id)),
          );
          const consumer = await startEntryEventConsumer();
          try {
            const row = await until(
              () => events.findOne({ deviceId: "post-check" }),
              (row) => row?.userId === null,
            );
            assert.equal(row?.memberName, null);
            assert.equal(
              await events.countDocuments({ deviceId: "post-check" }),
              1,
            );
          } finally {
            await consumer.stop();
          }
        },
      );

      await t.test(
        "erasure scrubs both queues in place and the consumer anonymizes late events",
        async () => {
          const member = await createUser();
          const id = await seedRequest(member);
          const live = event("queue-member", member.id);
          const failed = event("dead-member", member.id);
          const other = JSON.stringify(event("other-member", owner.id));
          await redis.rPush(queue, [
            other,
            JSON.stringify(live),
            "unparseable",
          ]);
          await redis.rPush(dead, [JSON.stringify(failed), other]);
          assert.equal((await approve(id)).status, 200);
          const anonymized = { userId: null, memberName: null };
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
          await redis.rPop(queue);

          // The event can arrive after the erasure sweep (for example from an exit).
          await redis.lPush(
            queue,
            JSON.stringify(event("late-member", member.id)),
          );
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
              (rows) => rows.length === 3,
            );
            assert.deepEqual(JSON.parse(messages[0]!), {
              ...invalid,
              ...anonymized,
            });
          } finally {
            await consumer.stop();
            await redis.del(lifecycleKey);
            await db.command({ collMod: "entry_events", validator: {} });
          }
        },
      );

      await t.test(
        "dead-letter fallback preserves member identity during a Mongo outage",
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
            assert.deepEqual(JSON.parse(raw!), queued);
            assert.equal(attemptedIds.length, 2);
            assert.match(attemptedIds[0]!, /^[0-9a-f]{24}$/);
            assert.equal(attemptedIds[1], attemptedIds[0]);
            assert.equal(
              failedReads,
              4,
              "Three pre-insert checks and the fallback check failed",
            );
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
        "startup repair reopens both legacy cases and skips a duplicate pending request",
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
          for (const index of [2, 3]) {
            assert.equal(
              (await requests.findOne({ _id: fixtures.insertedIds[index] }))
                ?.status,
              "approved",
            );
          }
          await requests.deleteOne({ _id: pending });
          await resumeLegacyAccountDeletions();
          assert.equal(
            (await requests.findOne({ _id: fixtures.insertedIds[2] }))?.status,
            "approved",
          );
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
          await redis.del([
            queue,
            dead,
            ...signupKeys,
            `og:inside:${gymId}`,
            ...createdUserIds.map((id) => `og:rl:body-metrics:${id}`),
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
