import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { emailOTP, twoFactor } from "better-auth/plugins";
import { expo } from "@better-auth/expo";
import { createHash, randomUUID } from "node:crypto";
import { getLegalConfig } from "../features/settings/legal.js";
import { MongoServerError, ObjectId } from "mongodb";
import {
  AccountUnavailableError,
  withAccountMutation,
} from "../core/accountLifecycle.js";
import { SubscriptionLockTimeoutError } from "../core/redisLock.js";
import { db, userCollection } from "../core/db.js";
import { acquireLock, redis } from "../core/redis.js";
import {
  createAuthSecondaryStorage,
  reserveAuthAttempt,
} from "./authStorage.js";
import { sendMail } from "../core/mailer.js";
import { env } from "../core/env.js";
import { enforceSessionPolicy } from "../features/gate/sharing.js";
import { isSessionRevoked, revokeUserSessions } from "./sessions.js";
import {
  isInitialAdminSeedInput,
  INITIAL_ADMIN_PHONE,
} from "./initialAdmin.js";
import {
  hasActivePhoneConflict,
  reconcilePhoneConflictsAfterUserChange,
} from "../repairs/phoneBackfill.js";
import {
  INVALID_PHONE_MESSAGE,
  InvalidPhoneNumberError,
  normalizePhoneToE164,
  PHONE_ALREADY_EXISTS_CODE,
  PHONE_ALREADY_EXISTS_MESSAGE,
} from "../lib/phone.js";
import {
  assertValidBodyMetricsUpdate,
  InvalidBodyMetricError,
} from "../features/me/bodyMetrics.js";

/** Converts a body-metric validation error into a BetterAuth 400 response. */
function assertBodyMetricsOrBadRequest(input: {
  age?: unknown;
  heightCm?: unknown;
  weightKg?: unknown;
}): void {
  try {
    assertValidBodyMetricsUpdate(input);
  } catch (err) {
    if (err instanceof InvalidBodyMetricError) {
      throw new APIError("BAD_REQUEST", { message: err.message });
    }
    throw err;
  }
}

function normalizePhoneForApi(value: unknown): string {
  try {
    return normalizePhoneToE164(value);
  } catch (error) {
    if (error instanceof InvalidPhoneNumberError) {
      throw new APIError("BAD_REQUEST", {
        code: "INVALID_PHONE_NUMBER",
        message: INVALID_PHONE_MESSAGE,
      });
    }
    throw error;
  }
}

const DEV_TEST_EMAIL_DOMAIN = "@test.com";
const DEV_TEST_OTP = "111111";

// Reserve OTP verification attempts atomically in one window per email, shared
// across OTP purposes. Issuing another code keeps the existing window.
const OTP_ATTEMPT_LIMIT = 5;
const OTP_ATTEMPT_WINDOW_SECONDS = 600;
const OTP_ATTEMPT_PATHS = new Set([
  "/email-otp/check-verification-otp",
  "/email-otp/verify-email",
  "/email-otp/reset-password",
  "/sign-in/email-otp",
]);

function isDevTestEmail(email: string): boolean {
  return (
    env.nodeEnv === "development" &&
    email.toLowerCase().endsWith(DEV_TEST_EMAIL_DOMAIN)
  );
}

function bypassableRateLimit(window: number, max: number) {
  return async (request: Request) => {
    if (env.nodeEnv === "development") {
      try {
        const body = await request.clone().json();
        if (typeof body?.email === "string" && isDevTestEmail(body.email)) {
          return false as const;
        }
      } catch {
        // Non-JSON or empty body—apply the normal rule
      }
    }
    return { window, max };
  };
}

function duplicatePhoneError(): APIError {
  return new APIError("BAD_REQUEST", {
    code: PHONE_ALREADY_EXISTS_CODE,
    message: PHONE_ALREADY_EXISTS_MESSAGE,
  });
}

function isPhoneIdentityDuplicateKey(error: unknown): boolean {
  return (
    error instanceof MongoServerError &&
    error.code === 11000 &&
    (error.keyPattern?.phoneE164 === 1 ||
      error.message.includes("user_phone_e164_unique"))
  );
}

// The hook precheck produces a user-friendly error; this adapter wrapper converts
// Mongo's atomic E11000 result to the same PHONE_ALREADY_EXISTS contract when
// two writes pass the precheck concurrently.
const baseDatabaseAdapter = mongodbAdapter(db);
const databaseAdapter: typeof baseDatabaseAdapter = (options) => {
  const adapter = baseDatabaseAdapter(options);
  return {
    ...adapter,
    async create(input) {
      try {
        return await adapter.create(input);
      } catch (error) {
        if (input.model === "user" && isPhoneIdentityDuplicateKey(error)) {
          throw duplicatePhoneError();
        }
        throw error;
      }
    },
    async update(input) {
      try {
        return await adapter.update(input);
      } catch (error) {
        if (input.model === "user" && isPhoneIdentityDuplicateKey(error)) {
          throw duplicatePhoneError();
        }
        throw error;
      }
    },
  };
};

async function assertPhoneAvailable(phoneE164: string): Promise<void> {
  const [existingUser, activeConflict] = await Promise.all([
    userCollection().findOne({ phoneE164 }, { projection: { _id: 1 } }),
    hasActivePhoneConflict(phoneE164),
  ]);
  if (existingUser || activeConflict) throw duplicatePhoneError();
}

// The read-only precheck above cannot stop two concurrent signups with the
// same phone: both can pass it before either insert lands. The unique index
// then rejects the second insert, but better-auth's sign-up route reaches the
// raw Mongo adapter without our wrapper and reports FAILED_TO_CREATE_USER (422)
// instead of PHONE_ALREADY_EXISTS. An atomic short-lived reservation makes the
// second request fail inside the hook with the proper 400. The reservation is
// left to expire rather than released, so it also covers the insert itself.
const PHONE_SIGNUP_RESERVATION_MS = 15_000;

async function reservePhoneForSignup(phoneE164: string): Promise<void> {
  const reserved = await acquireLock(
    `og:phone-signup:${phoneE164}`,
    randomUUID(),
    PHONE_SIGNUP_RESERVATION_MS,
  );
  if (!reserved) throw duplicatePhoneError();
}

async function withAuthAccount<T>(
  id: string,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await withAccountMutation(id, work);
  } catch (error) {
    if (error instanceof AccountUnavailableError) {
      throw new APIError("UNAUTHORIZED", {
        message: "Account is no longer active.",
      });
    }
    if (error instanceof SubscriptionLockTimeoutError) {
      throw new APIError("SERVICE_UNAVAILABLE", {
        message: "Account is busy. Please retry.",
      });
    }
    throw error;
  }
}

export const auth = betterAuth({
  baseURL: env.betterAuthUrl,
  secret: env.betterAuthSecret,
  // "opengym://" is the mobile app's deep-link scheme (@better-auth/expo).
  // "exp://" is development-only: Expo Go sends an exp://<lan-ip>:8081 origin.
  trustedOrigins: [
    ...env.trustedOrigins,
    "opengym://",
    ...(env.nodeEnv !== "production" ? ["exp://"] : []),
  ],
  database: databaseAdapter,

  secondaryStorage: createAuthSecondaryStorage(redis),

  emailAndPassword: {
    enabled: true,
    requireEmailVerification: true,
    minPasswordLength: 8,
    revokeSessionsOnPasswordReset: true,
  },

  user: {
    additionalFields: {
      firstName: { type: "string", required: true },
      lastName: { type: "string", required: true },
      phone: { type: "string", required: true },
      phoneE164: {
        type: "string",
        required: false,
        input: false,
        returned: false,
      },
      role: {
        type: "string",
        required: false,
        defaultValue: "member",
        input: false,
      },
      mustChangePassword: {
        type: "boolean",
        required: false,
        defaultValue: false,
        input: false,
      },
      sessionsValidAfter: {
        type: "date",
        required: false,
        input: false,
        returned: false,
      },
      sessionsValidAfterSessionId: {
        type: "string",
        required: false,
        input: false,
        returned: false,
      },
      // Region-neutral consents: text varies with the operator's applicable law
      // (KVKK, GDPR, CCPA...), so the field names are neutral.
      dataProcessingAccepted: { type: "boolean", required: true },
      privacyAccepted: { type: "boolean", required: true },
      dataProcessingAcceptedAt: { type: "date", required: false, input: false },
      privacyAcceptedAt: { type: "date", required: false, input: false },
      legalVersionAccepted: {
        type: "number",
        required: false,
        defaultValue: null,
        input: false,
      },
      // Member-provided age, height, and weight for mobile calorie calculator
      // defaults. `input: false`: BetterAuth's generic `update-user` and `sign-up`
      // endpoints cannot write them because those endpoints pass only through
      // session middleware; `requireRole`'s mustChangePassword check and Mongo
      // reread do not run (see AGENTS.md). The only write path is
      // PATCH /api/me/body-metrics.
      age: { type: "number", required: false, input: false },
      heightCm: { type: "number", required: false, input: false },
      weightKg: { type: "number", required: false, input: false },
    },
  },

  session: {
    // With secondaryStorage (Redis), session documents are NOT WRITTEN to Mongo
    // by default and live only in Redis. Phase 6 concurrent-session limits and
    // device-fingerprint churn detection query Mongo's "session" collection, so
    // this is enabled explicitly; reads still use Redis (no performance loss)
    storeSessionInDatabase: true,
    additionalFields: {
      deviceFingerprint: { type: "string", required: false, input: false },
    },
  },

  // The previous mobile client sends `kvkkAccepted`. Because BetterAuth checks
  // required additional fields before the database hook, move this value to the
  // neutral field at the request stage during rollout. The legacy field is not
  // defined in the schema, so it is neither written to Mongo nor returned.
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      if (
        ctx.path === "/sign-up/email" &&
        ctx.body.dataProcessingAccepted === undefined &&
        ctx.body.kvkkAccepted === true
      ) {
        ctx.body.dataProcessingAccepted = true;
      }
      if (
        OTP_ATTEMPT_PATHS.has(ctx.path) &&
        typeof ctx.body?.email === "string"
      ) {
        const email = ctx.body.email.trim().toLowerCase();
        if (!isDevTestEmail(email)) {
          const attempts = await reserveAuthAttempt(
            redis,
            `og:otp-attempts:${email}`,
            OTP_ATTEMPT_WINDOW_SECONDS,
          );
          if (attempts > OTP_ATTEMPT_LIMIT) {
            // Log a hash prefix, not the address: enough to correlate a
            // lockout campaign without writing personal data to the logs.
            console.warn("otp attempt cap exceeded", {
              emailHash: createHash("sha256")
                .update(email)
                .digest("hex")
                .slice(0, 12),
            });
            throw new APIError("TOO_MANY_REQUESTS", {
              code: "OTP_ATTEMPTS_EXCEEDED",
              message: "Too many verification attempts",
            });
          }
        }
      }

      // Keep session creation and user updates registered through the adapter's
      // cache publication. Refreshes on the read path are fenced by Redis.
      const adapter = ctx.context.internalAdapter;
      return {
        context: {
          context: {
            internalAdapter: {
              ...adapter,
              // HTTP auth endpoints also use the durable cutoff. Protected
              // Express routes already check it on their normal user read.
              ...(ctx.request && {
                findSession: async (token: string) => {
                  const found = await adapter.findSession(token);
                  if (!found) return null;
                  const user = await userCollection().findOne(
                    { _id: new ObjectId(found.user.id) },
                    {
                      projection: {
                        sessionsValidAfter: 1,
                        sessionsValidAfterSessionId: 1,
                      },
                    },
                  );
                  return user && !isSessionRevoked(user, found.session)
                    ? found
                    : null;
                },
              }),
              // BetterAuth calls this after consuming the reset proof and
              // before writing the new password on standalone Mongo.
              ...((ctx.path === "/reset-password" ||
                ctx.path === "/email-otp/reset-password") && {
                deleteUserSessions: (id: string) =>
                  withAuthAccount(id, async () => {
                    await revokeUserSessions(id);
                  }),
              }),
              createSession: (
                ...args: Parameters<typeof adapter.createSession>
              ) =>
                withAuthAccount(args[0], () => adapter.createSession(...args)),
              updateUser: (...args: Parameters<typeof adapter.updateUser>) =>
                withAuthAccount(args[0], () => adapter.updateUser(...args)),
              updateUserByEmail: async (
                ...args: Parameters<typeof adapter.updateUserByEmail>
              ) => {
                const account = await adapter.findUserByEmail(args[0]);
                if (!account)
                  throw new APIError("UNAUTHORIZED", {
                    message: "Account is no longer active.",
                  });
                return withAuthAccount(account.user.id, () =>
                  adapter.updateUser(account.user.id, args[1]),
                );
              },
            },
          },
        },
      };
    }),
    // A correct code proves possession of the mailbox, so a real user's
    // check + reset flow is not charged twice against the cap.
    after: createAuthMiddleware(async (ctx) => {
      if (
        !OTP_ATTEMPT_PATHS.has(ctx.path) ||
        typeof ctx.body?.email !== "string"
      ) {
        return;
      }
      const returned: unknown = ctx.context.returned;
      if (
        returned instanceof Error ||
        (returned instanceof Response && !returned.ok)
      ) {
        return;
      }
      const email = ctx.body.email.trim().toLowerCase();
      if (!isDevTestEmail(email)) {
        await redis.del(`og:otp-attempts:${email}`);
      }
    }),
  },

  databaseHooks: {
    user: {
      create: {
        before: async (user) => {
          const candidate = user as typeof user & {
            email?: string;
            phone?: unknown;
            dataProcessingAccepted?: boolean;
            privacyAccepted?: boolean;
            age?: unknown;
            heightCm?: unknown;
            weightKg?: unknown;
          };
          if (!candidate.dataProcessingAccepted || !candidate.privacyAccepted) {
            throw new APIError("BAD_REQUEST", {
              message:
                "Data processing notice and privacy policy consent are required.",
            });
          }
          // `input: false` already removes these fields from the registration
          // body; validation remains here so an out-of-range value cannot be
          // silently persisted if the fields become writable later.
          assertBodyMetricsOrBadRequest(candidate);
          const isInitialAdminSeed = isInitialAdminSeedInput(
            candidate.email,
            candidate.phone,
          );
          const phoneE164 = isInitialAdminSeed
            ? null
            : normalizePhoneForApi(candidate.phone);
          const legal = await getLegalConfig();
          if (phoneE164) {
            await assertPhoneAvailable(phoneE164);
            await reservePhoneForSignup(phoneE164);
          }
          const now = new Date();
          return {
            data: {
              ...user,
              ...(phoneE164
                ? { phone: phoneE164, phoneE164 }
                : { phone: INITIAL_ADMIN_PHONE }),
              role: "member",
              dataProcessingAcceptedAt: now,
              privacyAcceptedAt: now,
              legalVersionAccepted: legal.version,
            },
          };
        },
      },
      update: {
        before: async (user) => {
          const candidate = user as typeof user & {
            phone?: unknown;
            age?: unknown;
            heightCm?: unknown;
            weightKg?: unknown;
          };
          assertBodyMetricsOrBadRequest(candidate);

          if (!Object.prototype.hasOwnProperty.call(user, "phone")) return;

          const phoneE164 = normalizePhoneForApi(candidate.phone);
          if (await hasActivePhoneConflict(phoneE164)) {
            throw duplicatePhoneError();
          }
          return { data: { ...user, phone: phoneE164, phoneE164 } };
        },
        after: async (user) => {
          const updated = user as typeof user & { id?: unknown };
          if (typeof updated.id === "string") {
            await reconcilePhoneConflictsAfterUserChange(updated.id);
          }
        },
      },
    },
    // Phase 6—account-sharing detection: stamps the device fingerprint onto the
    // session at sign-in and applies the concurrent-session limit and fingerprint
    // churn detection after session creation
    session: {
      create: {
        before: async (session, ctx) => {
          const candidate = session as typeof session & {
            deviceFingerprint?: string;
          };
          const fp =
            ctx?.headers?.get?.("x-device-fingerprint") ??
            ctx?.request?.headers?.get?.("x-device-fingerprint") ??
            null;
          if (fp && /^[a-f0-9]{64}$/.test(fp)) {
            return { data: { ...candidate, deviceFingerprint: fp } };
          }
        },
        after: async (session) => {
          try {
            const subject = session as unknown as { userId: string };
            await withAccountMutation(subject.userId, () =>
              enforceSessionPolicy(subject),
            );
          } catch (err) {
            if (!(err instanceof AccountUnavailableError)) {
              console.error("session policy enforcement failed:", err);
            }
          }
        },
      },
      // BetterAuth deletes Redis session blobs only for tokens listed in
      // "active-sessions-<userId>". Also remove the blob of each Mongo row
      // deleted through the library's other session management routes.
      delete: {
        after: async (session) => {
          await redis.del(session.token).catch(console.error);
        },
      },
    },
  },

  plugins: [
    expo(),
    emailOTP({
      sendVerificationOnSignUp: true,
      otpLength: 6,
      expiresIn: 600,
      storeOTP: "hashed",
      resendStrategy: "rotate",
      generateOTP({ email }) {
        return isDevTestEmail(email) ? DEV_TEST_OTP : undefined;
      },
      async sendVerificationOTP({ email, otp, type }) {
        if (isInitialAdminSeedInput(email, INITIAL_ADMIN_PHONE)) return;
        if (isDevTestEmail(email)) {
          console.log(
            `[mail:dev-test] to=${email} type=${type} otp=${otp} (SMTP skipped, @test.com)`,
          );
          return;
        }
        const subjects: Record<string, string> = {
          "email-verification": "OpenGym e-posta doğrulama kodunuz",
          "sign-in": "OpenGym giriş kodunuz",
          "forget-password": "OpenGym şifre sıfırlama kodunuz",
        };
        await sendMail({
          to: email,
          subject: subjects[type] ?? "OpenGym doğrulama kodunuz",
          text: `Doğrulama kodunuz: ${otp}\nKod 10 dakika geçerlidir.`,
        });
      },
    }),
    // Phase 5—US-3: MFA for sensitive admin operations (role assignment). The
    // Mongo adapter creates the "twoFactor" collection without a migration
    twoFactor({
      issuer: "OpenGym",
      otpOptions: {
        storeOTP: "hashed",
        async sendOTP({ user, otp }) {
          await sendMail({
            to: user.email,
            subject: "OpenGym güvenlik kodunuz",
            text: `Güvenlik kodunuz: ${otp}\nKod 3 dakika geçerlidir.`,
          });
        },
      },
    }),
  ],

  rateLimit: {
    enabled: true,
    storage: "secondary-storage",
    window: 60,
    max: 60,
    customRules: {
      "/sign-up/email": bypassableRateLimit(60, 3),
      "/sign-in/email": bypassableRateLimit(60, 5),
      "/email-otp/send-verification-otp": bypassableRateLimit(60, 3),
      "/email-otp/verify-email": bypassableRateLimit(60, 5),
      "/email-otp/request-password-reset": bypassableRateLimit(60, 3),
      "/email-otp/check-verification-otp": bypassableRateLimit(60, 5),
      "/email-otp/reset-password": bypassableRateLimit(60, 5),
      "/two-factor/send-otp": { window: 60, max: 3 },
      "/two-factor/verify-totp": { window: 60, max: 5 },
      "/two-factor/verify-otp": { window: 60, max: 5 },
    },
  },
});
