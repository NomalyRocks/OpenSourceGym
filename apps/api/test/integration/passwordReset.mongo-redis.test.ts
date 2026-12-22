import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express from "express";
import { ObjectId } from "mongodb";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((ready) => {
    resolve = ready;
  });
  return { promise, resolve };
}

const mongoUri = process.env.TEST_MONGODB_URI;
const redisUri = process.env.TEST_REDIS_URL;

test(
  "identity and session controls with standalone Mongo and Redis",
  {
    skip:
      mongoUri && redisUri
        ? false
        : "TEST_MONGODB_URI and TEST_REDIS_URL are not defined",
  },
  async (t) => {
    const databaseName = `opengym_reset_${randomUUID().replaceAll("-", "")}`;
    const isolatedRedisUrl = new URL(redisUri!);
    isolatedRedisUrl.pathname = "/4";
    // Development mode makes @test.com addresses use the fixed dev OTP.
    process.env.NODE_ENV = "development";
    process.env.MONGODB_URI = `${mongoUri!}/${databaseName}`;
    process.env.REDIS_URL = isolatedRedisUrl.toString();
    process.env.BETTER_AUTH_URL = "http://localhost:3000";
    process.env.BETTER_AUTH_SECRET =
      "password-reset-integration-test-secret-at-least-32-characters";
    const bootstrapPassword = "integration-bootstrap-password";
    process.env.INITIAL_ADMIN_PASSWORD = bootstrapPassword;
    delete process.env.SMTP_HOST;

    const [
      { auth },
      { db, mongoClient, userCollection, sessionCollection },
      { connectRedis, redis },
      { boundedAuthHandler },
      { membersRouter },
      { profileRouter },
      {
        INITIAL_ADMIN_EMAIL,
        seedInitialAdmin,
        warnIfUsingDefaultAdminPassword,
      },
      { DEV_INITIAL_ADMIN_PASSWORD, INITIAL_ADMIN_PHONE },
    ] = await Promise.all([
      import("../../src/auth/auth.js"),
      import("../../src/core/db.js"),
      import("../../src/core/redis.js"),
      import("../../src/auth/http.js"),
      import("../../src/features/members/router.js"),
      import("../../src/features/me/profileRouter.js"),
      import("../../src/auth/seed.js"),
      import("../../src/auth/initialAdmin.js"),
    ]);

    const app = express();
    app.all("/api/auth/{*splat}", boundedAuthHandler(auth.handler));
    app.use(express.json());
    app.use("/api/admin", membersRouter);
    app.use("/api/me", profileRouter);
    const server = createServer(app);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    const email = "reset-orphan@test.com";
    const devOtp = "111111";

    async function post(
      path: string,
      body: Record<string, unknown>,
    ): Promise<Response> {
      return auth.handler(
        new Request(`http://localhost:3000/api/auth${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "http://localhost:5173",
          },
          body: JSON.stringify(body),
        }),
      );
    }

    async function signIn(password: string, address = email): Promise<string> {
      const response = await fetch(`${base}/api/auth/sign-in/email`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:5173",
        },
        body: JSON.stringify({ email: address, password }),
      });
      assert.equal(response.status, 200);
      const cookie = response.headers.get("set-cookie")?.split(";", 1)[0];
      assert.ok(cookie);
      return cookie;
    }

    function sessionToken(cookie: string): string {
      const token = decodeURIComponent(
        cookie.slice(cookie.indexOf("=") + 1),
      ).split(".", 1)[0];
      assert.ok(token);
      return token;
    }

    function profile(cookie: string): Promise<Response> {
      return fetch(`${base}/api/me/profile`, { headers: { cookie } });
    }

    function adminCall(
      cookie: string,
      path: string,
      body: unknown,
      method = "POST",
    ) {
      return fetch(`${base}/api/admin${path}`, {
        method,
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    }

    async function assertError(
      response: Response,
      status: number,
      code: string,
    ) {
      assert.equal(response.status, status);
      assert.equal((await response.json()).code, code);
    }

    async function sessionUserId(cookie: string): Promise<string | null> {
      const response = await auth.handler(
        new Request("http://localhost:3000/api/auth/get-session", {
          headers: { cookie, origin: "http://localhost:5173" },
        }),
      );
      const body = (await response.json()) as {
        user?: { id?: string };
      } | null;
      return body?.user?.id ?? null;
    }

    try {
      await mongoClient.connect();
      await connectRedis();
      await redis.flushDb();

      const signUp = await post("/sign-up/email", {
        name: "Reset Test",
        firstName: "Reset",
        lastName: "Test",
        email,
        password: "old-password-1234",
        phone: "539 123 45 67",
        dataProcessingAccepted: true,
        privacyAccepted: true,
      });
      assert.equal(signUp.status, 200);
      await db
        .collection("user")
        .updateOne({ email }, { $set: { emailVerified: true } });
      const user = await db.collection("user").findOne({ email });
      assert.ok(user);
      const userId = user._id.toString();

      const listed = await signIn("old-password-1234");
      const orphaned = await signIn("old-password-1234");
      const tokens = (
        await db
          .collection("session")
          .find({ userId: user._id }, { projection: { token: 1 } })
          .toArray()
      ).map((session) => String(session.token));
      assert.equal(tokens.length, 2);

      // Include a legacy cache entry that is missing from the session list.
      const listKey = `active-sessions-${userId}`;
      const list = JSON.parse((await redis.get(listKey)) ?? "[]") as {
        token: string;
      }[];
      const orphanToken = sessionToken(orphaned);
      assert.ok(tokens.includes(orphanToken));
      const orphanCache = await redis.get(orphanToken);
      assert.ok(orphanCache);
      await redis.set(
        listKey,
        JSON.stringify(list.filter((entry) => entry.token !== orphanToken)),
      );
      assert.equal(await sessionUserId(orphaned), userId);
      assert.equal(await sessionUserId(listed), userId);

      const resetRequest = await post("/email-otp/request-password-reset", {
        email,
      });
      assert.equal(resetRequest.status, 200);
      await t.test(
        "pre-reset password proof cannot issue a post-reset session",
        async (t) => {
          const { password } = await auth.$context;
          const verifyPassword = password.verify;
          const checked = deferred();
          const continueSignIn = deferred();
          t.mock.method(
            password,
            "verify",
            async (input: Parameters<typeof verifyPassword>[0]) => {
              const valid = await verifyPassword(input);
              if (valid && input.password === "old-password-1234") {
                checked.resolve();
                await continueSignIn.promise;
              }
              return valid;
            },
          );
          const inFlight = post("/sign-in/email", {
            email,
            password: "old-password-1234",
          });
          try {
            await Promise.race([
              checked.promise,
              inFlight.then(() =>
                assert.fail("Expected a paused password check"),
              ),
            ]);
            const reset = await post("/email-otp/reset-password", {
              email,
              otp: devOtp,
              password: "new-password-5678",
            });
            assert.equal(reset.status, 200);
          } finally {
            continueSignIn.resolve();
            await inFlight;
          }
          assert.equal((await inFlight).status, 401);
        },
      );

      for (const token of tokens) {
        assert.equal(await redis.get(token), null, "Redis blob survived");
      }
      assert.equal(await sessionUserId(orphaned), null);
      assert.equal(await sessionUserId(listed), null);
      assert.equal(
        await db.collection("session").countDocuments({ userId: user._id }),
        0,
      );
      const cutoffUser = await userCollection().findOne({ _id: user._id });
      assert.ok(cutoffUser?.sessionsValidAfter instanceof Date);
      await redis.set(orphanToken, orphanCache, {
        expiration: { type: "EX", value: 30 },
      });
      await assertError(await profile(orphaned), 401, "AUTH_REQUIRED");
      assert.equal(await sessionUserId(orphaned), null);
      const fresh = await signIn("new-password-5678");
      assert.equal((await profile(fresh)).status, 200);

      await t.test(
        "session cutoff compares milliseconds within one second",
        async () => {
          const freshToken = sessionToken(fresh);
          const cache = await redis.get(freshToken);
          assert.ok(cache);
          const cached = JSON.parse(cache) as {
            session: { createdAt: string };
          };
          const baseMs = Math.floor(Date.now() / 1000) * 1000;
          const cutoff = new Date(baseMs + 500);
          await userCollection().updateOne(
            { _id: user._id },
            { $set: { sessionsValidAfter: cutoff } },
          );
          for (const [ms, status] of [
            [499, 401],
            [501, 200],
          ] as const) {
            cached.session.createdAt = new Date(baseMs + ms).toISOString();
            await redis.set(freshToken, JSON.stringify(cached), {
              expiration: { type: "EX", value: 30 },
            });
            assert.equal((await profile(fresh)).status, status);
          }
        },
      );

      let ownerCookie = "";
      let ownerId: ObjectId;
      await t.test(
        "owner seed rejects collisions, preserves legacy credentials, and resumes an unfinished signup",
        async () => {
          const existingPassword = "existing-admin-password";
          const existing = await auth.api.signUpEmail({
            body: {
              email: INITIAL_ADMIN_EMAIL,
              password: existingPassword,
              name: "Existing Account",
              firstName: "Existing",
              lastName: "Account",
              phone: "539 123 45 68",
              dataProcessingAccepted: true,
              privacyAccepted: true,
            },
          });
          const id = new ObjectId(existing.user.id);
          const before = await userCollection().findOne({ _id: id });
          await assert.rejects(seedInitialAdmin, /incompatible account/);
          assert.deepEqual(await userCollection().findOne({ _id: id }), before);
          await userCollection().updateOne(
            { _id: id },
            { $set: { role: "admin", emailVerified: true } },
          );
          const adminBefore = await userCollection().findOne({ _id: id });
          await assert.rejects(seedInitialAdmin, /incompatible account/);
          assert.deepEqual(
            await userCollection().findOne({ _id: id }),
            adminBefore,
          );
          assert.equal(
            await userCollection().countDocuments({ role: "owner" }),
            0,
          );

          await userCollection().updateOne(
            { _id: id },
            {
              $set: {
                role: "member",
                phone: INITIAL_ADMIN_PHONE,
                emailVerified: false,
              },
              $unset: { phoneE164: "" },
            },
          );
          await db.collection("account").deleteMany({ userId: id });
          await seedInitialAdmin();
          assert.equal(
            (await userCollection().findOne({ _id: id }))?.mustChangePassword,
            true,
          );
          assert.ok(await signIn(bootstrapPassword, INITIAL_ADMIN_EMAIL));

          await userCollection().updateOne(
            { _id: id },
            { $set: { role: "member", email: "old-bootstrap@test.com" } },
          );
          await seedInitialAdmin();
          const owner = await userCollection().findOne({
            email: INITIAL_ADMIN_EMAIL,
          });
          assert.ok(owner);
          assert.notEqual(owner._id.toHexString(), id.toHexString());
          assert.equal(owner.role, "owner");
          assert.equal(owner.emailVerified, true);
          ownerId = owner._id;
          ownerCookie = await signIn(bootstrapPassword, INITIAL_ADMIN_EMAIL);
        },
      );

      await t.test(
        "a persisted development owner password blocks production and LAN startup",
        async () => {
          const { internalAdapter, password } = await auth.$context;
          const { env } = await import("../../src/core/env.js");
          const ownerUserId = ownerId.toHexString();
          const restored = await password.hash(bootstrapPassword);
          const localDefault = await password.hash(DEV_INITIAL_ADMIN_PASSWORD);
          const production = { nodeEnv: "production" } as const;
          const lan = { nodeEnv: "development", allowDevLan: true } as const;
          assert.equal(env.nodeEnv, "development");
          await internalAdapter.updatePassword(ownerUserId, localDefault);
          try {
            await assert.rejects(
              warnIfUsingDefaultAdminPassword(production),
              /built-in development password/,
            );
            await assert.rejects(
              warnIfUsingDefaultAdminPassword(lan),
              /built-in development password/,
            );
          } finally {
            await internalAdapter.updatePassword(ownerUserId, restored);
          }
          await warnIfUsingDefaultAdminPassword(production);
          await warnIfUsingDefaultAdminPassword(lan);
        },
      );

      await t.test(
        "initial password limits attempts and preserves only the caller's session",
        async () => {
          const otherCookie = await signIn(
            bootstrapPassword,
            INITIAL_ADMIN_EMAIL,
          );
          const endpoint = (
            currentPassword: string,
            newPassword = "replacement-password",
          ) =>
            adminCall(ownerCookie, "/initial-password", {
              currentPassword,
              newPassword,
            });
          await assertError(
            await endpoint(bootstrapPassword, bootstrapPassword),
            400,
            "PASSWORD_UNCHANGED",
          );
          for (let attempt = 0; attempt < 5; attempt++) {
            await assertError(
              await endpoint("incorrect-password"),
              400,
              "CURRENT_PASSWORD_INVALID",
            );
          }
          await assertError(
            await endpoint(bootstrapPassword),
            429,
            "RATE_LIMITED",
          );
          const key = `og:initial-password-attempts:${ownerId.toHexString()}`;
          assert.ok((await redis.ttl(key)) > 0);
          await redis.del(key);

          const otherToken = sessionToken(otherCookie);
          const listKey = `active-sessions-${ownerId.toHexString()}`;
          const entries = JSON.parse((await redis.get(listKey)) ?? "[]") as {
            token: string;
          }[];
          await redis.set(
            listKey,
            JSON.stringify(entries.filter(({ token }) => token !== otherToken)),
            {
              expiration: { type: "KEEPTTL" },
            },
          );
          assert.equal((await endpoint(bootstrapPassword)).status, 200);
          assert.equal(await redis.get(key), null);
          assert.equal(await redis.get(otherToken), null);
          assert.equal(
            await sessionCollection().countDocuments({ userId: ownerId }),
            1,
          );
          assert.equal((await profile(ownerCookie)).status, 200);
          await assertError(await profile(otherCookie), 401, "AUTH_REQUIRED");
          await assertError(
            await endpoint("replacement-password"),
            403,
            "INITIAL_PASSWORD_CHANGE_NOT_REQUIRED",
          );
          const authResponse = await auth.handler(
            new Request("http://localhost:3000/api/auth/get-session", {
              headers: { cookie: ownerCookie },
            }),
          );
          const authSession = (await authResponse.json()) as {
            user?: Record<string, unknown>;
          };
          assert.ok(authSession.user);
          assert.equal("sessionsValidAfter" in authSession.user, false);
          assert.equal(
            "sessionsValidAfterSessionId" in authSession.user,
            false,
          );
        },
      );

      await t.test(
        "gym scope is retained only between admin and staff",
        async () => {
          const gymId = new ObjectId();
          const target = new ObjectId();
          const path = `/users/${target.toHexString()}`;
          await db
            .collection("gyms")
            .insertOne({ _id: gymId, name: "Test gym" });
          await userCollection().insertOne({
            _id: target,
            email: "role-scope@test.com",
            name: "Role Scope",
            role: "member",
            gymIds: [gymId.toHexString()],
          });
          const change = (role: string) =>
            adminCall(ownerCookie, `${path}/role`, { role });
          const assign = () =>
            adminCall(
              ownerCookie,
              `${path}/gyms`,
              { gymIds: [gymId.toHexString()] },
              "PUT",
            );
          await assertError(await assign(), 400, "INVALID_USER_OR_ROLE");
          assert.equal((await change("admin")).status, 200);
          assert.equal(
            (await userCollection().findOne({ _id: target }))?.gymIds,
            undefined,
          );
          assert.equal((await assign()).status, 200);
          assert.equal((await change("staff")).status, 200);
          assert.deepEqual(
            (await userCollection().findOne({ _id: target }))?.gymIds,
            [gymId.toHexString()],
          );
          assert.equal((await change("owner")).status, 200);
          await userCollection().updateOne(
            { _id: target },
            { $set: { gymIds: [gymId.toHexString()] } },
          );
          assert.equal((await change("staff")).status, 200);
          assert.equal(
            (await userCollection().findOne({ _id: target }))?.gymIds,
            undefined,
          );
        },
      );

      await t.test(
        "role step-up caps simultaneous verification attempts",
        async () => {
          await userCollection().updateOne(
            { _id: ownerId },
            { $set: { twoFactorEnabled: true } },
          );
          const path = `/users/${userId}/role`;
          const attempts = await Promise.all(
            Array.from({ length: 8 }, () =>
              adminCall(ownerCookie, path, {
                role: "admin",
                mfaMethod: "totp",
                mfaCode: "invalid",
              }),
            ),
          );
          assert.equal(
            attempts.filter(({ status }) => status === 403).length,
            5,
          );
          assert.equal(
            attempts.filter(({ status }) => status === 429).length,
            3,
          );
          for (const response of attempts) {
            await assertError(
              response,
              response.status,
              response.status === 403 ? "MFA_INVALID" : "MFA_LOCKED",
            );
          }
          const ttl = await redis.ttl(`og:mfa-fail:${ownerId.toHexString()}`);
          assert.ok(ttl > 0 && ttl <= 900);
        },
      );

      await t.test(
        "auth body limit handles length and chunked requests",
        async () => {
          const authBody = JSON.stringify({
            email,
            password: "new-password-5678",
          });
          const limit = 64 * 1024;
          function sendBody(chunks: string[], declared?: number) {
            return new Promise<{ status: number | undefined; text: string }>(
              (resolve, reject) => {
                const req = request(
                  `${base}/api/auth/sign-in/email`,
                  {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      origin: "http://localhost:5173",
                      ...(declared === undefined
                        ? {}
                        : { "content-length": declared }),
                    },
                  },
                  (res) => {
                    res.setEncoding("utf8");
                    let text = "";
                    res.on("data", (chunk: string) => {
                      text += chunk;
                    });
                    res.on("end", () =>
                      resolve({ status: res.statusCode, text }),
                    );
                    res.on("error", reject);
                  },
                );
                req.on("error", reject);
                for (const chunk of chunks) req.write(chunk);
                req.end();
              },
            );
          }
          assert.equal(
            (await sendBody([authBody, " ".repeat(limit - authBody.length)]))
              .status,
            200,
          );
          const chunked = await sendBody([authBody, " ".repeat(limit)]);
          assert.equal(chunked.status, 413);
          assert.equal(JSON.parse(chunked.text).code, "AUTH_BODY_TOO_LARGE");
          const declared = await sendBody([], limit + 1);
          assert.equal(declared.status, 413);
          assert.equal(JSON.parse(declared.text).code, "AUTH_BODY_TOO_LARGE");
        },
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await db.dropDatabase().catch(() => undefined);
      if (redis.isOpen) {
        await redis.flushDb().catch(() => undefined);
        await redis.quit();
      }
      await mongoClient.close();
    }
  },
);
