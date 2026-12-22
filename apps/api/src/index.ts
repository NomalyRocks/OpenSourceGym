import { createServer } from "node:http";
import express from "express";
import type {
  HealthResponse,
  ReadinessCheck,
  ReadinessResponse,
} from "@opengym/shared";
import { env } from "./core/env.js";
import { clearAbandonedAccountOperations } from "./core/accountLifecycle.js";
import { connectRedis, redis } from "./core/redis.js";
import { db, mongoClient } from "./core/db.js";
import { auth } from "./auth/auth.js";
import {
  seedInitialAdmin,
  warnIfUsingDefaultAdminPassword,
} from "./auth/seed.js";
import { boundedAuthHandler } from "./auth/http.js";
import { ensureIndexes } from "./core/indexes.js";
import { adminRouter } from "./features/admin/router.js";
import { meRouter } from "./features/me/router.js";
import { gymsRouter } from "./features/gyms/router.js";
import { memberControlsRouter } from "./features/members/controlsRouter.js";
import { chainReportsRouter } from "./features/reports/router.js";
import {
  startRenewalReminderScheduler,
  type RenewalReminderScheduler,
} from "./features/reports/renewalReminders.js";
import { attachDeviceGateway } from "./features/devices/gateway.js";
import {
  startEntryEventConsumer,
  type EntryEventConsumer,
} from "./features/gate/eventQueue.js";
import {
  startOccupancyReaper,
  type OccupancyReaper,
} from "./features/gyms/occupancy.js";
import {
  startFreezeReaper,
  type FreezeReaper,
} from "./features/freeze/freeze.js";
import { renameLegacyConsentFields } from "./repairs/consentFieldRename.js";
import { getLegalConfig } from "./features/settings/legal.js";
import { backfillLegacyUserPhones } from "./repairs/phoneBackfill.js";
import { repairLegacySubscriptionOverlaps } from "./features/subscriptions/subscriptions.js";
import {
  assertProductionProfilePhotoConfig,
  startProfilePhotoCleanupReaper,
  type ProfilePhotoCleanupReaper,
} from "./features/profilePhoto/profilePhoto.js";
import {
  startBillingAuditReconciler,
  type BillingAuditReconciler,
} from "./features/payments/auditRecovery.js";
import { redactLegacyDetachedData } from "./repairs/redactLegacyDetachedData.js";
import { sendApiError } from "./core/apiError.js";
import { resumeLegacyAccountDeletions } from "./repairs/resumeLegacyAccountDeletions.js";
import { redactSharingAuditDevices } from "./repairs/redactSharingAuditDevices.js";
import { seedLegacyMonthPackages } from "./repairs/seedLegacyPackages.js";
import { openApiRouter } from "./openapi/router.js";

const app = express();
if (env.trustProxy > 0) app.set("trust proxy", env.trustProxy);

// BetterAuth parses its own body; it must be mounted BEFORE express.json()
app.all(["/api/auth", "/api/auth/{*splat}"], boundedAuthHandler(auth.handler));

app.use(express.json());

app.use("/api", openApiRouter);
// BEFORE adminRouter: adminRouter defines broad paths, so the more specific
// prefixes must match first. Gym-scoped routes (including devices and per-gym
// reports) live under /api/admin/gyms/:gymId/...
app.use("/api/admin/gyms", gymsRouter);
app.use("/api/admin/reports", chainReportsRouter);
app.use("/api/admin", adminRouter);
// AFTER adminRouter: it owns GET /users/directory, which GET /users/:id here
// would otherwise swallow.
app.use("/api/admin", memberControlsRouter);
app.use("/api/me", meRouter);

// The registration screen must show consent text before sign-in: this returns
// only operator-published legal document URLs and contains no personal data.
app.get("/api/legal", async (_req, res) => {
  res.json(await getLegalConfig());
});

// Liveness only reports that the process responds. The orchestrator uses it to
// decide whether to restart the process, so it does not probe dependencies.
app.get("/health", (_req, res) => {
  const body: HealthResponse = {
    status: "ok",
    service: "opengym-api",
    timestamp: new Date().toISOString(),
  };
  res.json(body);
});

async function probe(check: () => Promise<unknown>): Promise<ReadinessCheck> {
  try {
    await check();
    return { status: "up" };
  } catch (err) {
    // Redis socket errors can have an empty message; if the field is absent,
    // the reason for being "down" disappears completely.
    const message = err instanceof Error ? err.message : String(err);
    return { status: "down", error: message || "unknown error" };
  }
}

// A hung dependency must fail the probe rather than hang it: without a timeout
// the orchestrator waits on the response instead of reading the 503 it needs to
// act on, which is the opposite of what readiness is for.
const READINESS_PROBE_TIMEOUT_MS = 2000;

// Readiness probes actual dependencies. If Mongo, Redis, or the turnstile event
// consumer disconnects, return 503 even while the process is alive—no silent failure.
app.get("/health/ready", async (_req, res) => {
  const [mongo, redisCheck] = await Promise.all([
    probe(() =>
      db.command({ ping: 1 }, { timeoutMS: READINESS_PROBE_TIMEOUT_MS }),
    ),
    probe(() =>
      redis.withCommandOptions({ timeout: READINESS_PROBE_TIMEOUT_MS }).ping(),
    ),
  ]);
  const consumerUp = entryEventConsumer?.isHealthy() ?? false;
  const entry: ReadinessCheck = consumerUp
    ? { status: "up" }
    : { status: "down", error: "turnstile event consumer is not running" };

  const checks = { mongo, redis: redisCheck, entryEventConsumer: entry };
  const healthy = Object.values(checks).every((c) => c.status === "up");
  const body: ReadinessResponse = {
    status: healthy ? "ok" : "degraded",
    service: "opengym-api",
    timestamp: new Date().toISOString(),
    checks,
  };
  res.status(healthy ? 200 : 503).json(body);
});

function bodyParserErrorType(error: unknown): string | null {
  return typeof error === "object" && error !== null && "type" in error
    ? String(error.type)
    : null;
}

// Terminal error handler: responses must always follow the {code, message}
// contract. Otherwise Express's default handler returns HTML and leaks the stack
// trace to the client outside production.
app.use(
  (
    error: unknown,
    req: express.Request,
    res: express.Response,
    next: express.NextFunction,
  ) => {
    const parserErrorType = bodyParserErrorType(error);
    if (
      parserErrorType === "entity.too.large" &&
      req.path.startsWith("/api/me/profile-photo")
    ) {
      sendApiError(
        res,
        413,
        "PAYLOAD_TOO_LARGE",
        "Photo must be at most 10 MB.",
      );
      return;
    }

    // Body-parser errors carry the raw request body (passwords)
    // on `error.body` and in their message, so only the type is logged.
    if (parserErrorType) {
      console.error(
        `request error: ${req.method} ${req.path} (${parserErrorType})`,
      );
    } else {
      console.error(`request error: ${req.method} ${req.path}`, error);
    }

    // Once response streaming starts, the body cannot change; let Express close it
    if (res.headersSent) {
      next(error);
      return;
    }
    if (parserErrorType === "entity.parse.failed") {
      sendApiError(res, 400, "INVALID_REQUEST", "Invalid request body.");
      return;
    }
    sendApiError(
      res,
      500,
      "INTERNAL_ERROR",
      "An unexpected error occurred. Please try again.",
    );
  },
);

const server = createServer(app);

let entryEventConsumer: EntryEventConsumer | null = null;
let reminderScheduler: RenewalReminderScheduler | null = null;
let occupancyReaper: OccupancyReaper | null = null;
let freezeReaper: FreezeReaper | null = null;
let billingAuditReconciler: BillingAuditReconciler | null = null;
let profilePhotoCleanupReaper: ProfilePhotoCleanupReaper | null = null;

async function main() {
  assertProductionProfilePhotoConfig();
  await mongoClient.connect();
  await clearAbandonedAccountOperations();
  await backfillLegacyUserPhones();
  await renameLegacyConsentFields();
  await ensureIndexes();
  await redactSharingAuditDevices();
  await resumeLegacyAccountDeletions();
  await redactLegacyDetachedData();
  await seedLegacyMonthPackages();
  await connectRedis();
  await repairLegacySubscriptionOverlaps();
  await seedInitialAdmin();
  await warnIfUsingDefaultAdminPassword();
  attachDeviceGateway(server);
  entryEventConsumer = await startEntryEventConsumer();
  reminderScheduler = startRenewalReminderScheduler();
  occupancyReaper = startOccupancyReaper();
  freezeReaper = startFreezeReaper();
  billingAuditReconciler = startBillingAuditReconciler();
  profilePhotoCleanupReaper = startProfilePhotoCleanupReaper();
  server.listen(env.port, env.host, () => {
    console.log(`opengym-api listening on :${env.port}`);
  });
}

/** Force-terminates the process when shutdown exceeds this duration. */
const SHUTDOWN_TIMEOUT_MS = 15_000;

let shuttingDown = false;

// Without SIGTERM handling, `docker stop` and deploy cut in-flight requests short
// and leave the turnstile event consumer unfinished. Order matters: first stop
// accepting requests, then stop the background worker, and close data connections last.
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received; shutdown starting`);

  const forceExit = setTimeout(() => {
    console.error("shutdown timed out; force-terminating process");
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  // The process must still exit if this timer is the only task awaiting shutdown
  forceExit.unref();

  await step("http server", 5000, () => {
    return new Promise<void>((resolve) => {
      server.close(() => resolve());
      // Keep-alive connections may not close on their own
      server.closeIdleConnections();
    });
  });
  // The scheduler uses Redis and Mongo; closing them before the active run ends
  // can leave a reminder record written but not sent.
  await step("reminder scheduler", 10_000, () =>
    reminderScheduler ? reminderScheduler.stop() : Promise.resolve(),
  );
  // Also Redis-backed, and for the same reason it is stopped before the
  // connection closes.
  await step("occupancy reaper", 5000, () =>
    occupancyReaper ? occupancyReaper.stop() : Promise.resolve(),
  );
  // Takes the per-user subscription lock (Redis), so it stops before Redis closes.
  await step("freeze reaper", 5000, () =>
    freezeReaper ? freezeReaper.stop() : Promise.resolve(),
  );
  await step("turnstile event consumer", 5000, () =>
    entryEventConsumer ? entryEventConsumer.stop() : Promise.resolve(),
  );
  await step("billing audit reconciler", 5000, () =>
    billingAuditReconciler ? billingAuditReconciler.stop() : Promise.resolve(),
  );
  await step("profile photo cleanup reaper", 5000, () =>
    profilePhotoCleanupReaper
      ? profilePhotoCleanupReaper.stop()
      : Promise.resolve(),
  );
  await step("redis", 3000, () => redis.quit().then(() => undefined));
  try {
    redis.destroy();
  } catch {
    // The connection is already closed if quit() succeeded
  }
  await step("mongo", 5000, () => mongoClient.close());

  console.log("shutdown complete");
  clearTimeout(forceExit);
  process.exit(0);
}

/**
 * Runs one shutdown step with a time limit. A stuck step (for example, quit()
 * while Redis is unreachable) must not block later steps; otherwise the process
 * reaches force-exit without closing the Mongo connection cleanly.
 */
async function step(
  name: string,
  ms: number,
  run: () => Promise<unknown>,
): Promise<void> {
  try {
    await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        setTimeout(
          () => reject(new Error(`did not complete within ${ms}ms`)),
          ms,
        ).unref();
      }),
    ]);
  } catch (err) {
    console.error(`shutdown step failed (${name}):`, err);
  }
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

main().catch((err) => {
  console.error("startup failed:", err);
  process.exit(1);
});
