import { Router } from "express";
import type { ObjectId } from "mongodb";
import { z } from "zod";
import type { ApiErrorCode, DeletionRequest, Page } from "@opengym/shared";
import { sendApiError } from "../../core/apiError.js";
import { db, toObjectId, userCollection } from "../../core/db.js";
import {
  AccountUnavailableError,
  withAccountMutation,
} from "../../core/accountLifecycle.js";
import { SubscriptionLockTimeoutError } from "../../core/redisLock.js";
import { logAudit } from "../../core/audit.js";
import { authed, requireRole } from "../../core/middleware.js";
import {
  findPage,
  pageQuerySchema,
  toInvalidCursorResponse,
} from "../../lib/pagination.js";
import { eraseAccount, type ErasureConflict } from "./eraseAccount.js";

export const deletionRequestsRouter: Router = Router();

const deletionRequestQuerySchema = pageQuerySchema.extend({
  status: z.enum(["pending", "approved", "rejected"]).optional(),
});

// Phase 5 — Data protection: account deletion request list (admin only)
// Cursor pagination + status filter
deletionRequestsRouter.get(
  "/deletion-requests",
  requireRole("owner"),
  async (req, res) => {
    const query = deletionRequestQuerySchema.safeParse(req.query);
    if (!query.success) {
      sendApiError(
        res,
        400,
        "INVALID_REQUEST",
        "Invalid list query parameters.",
      );
      return;
    }
    const { cursor, limit, status } = query.data;

    const page = await findPage(db.collection("deletion_requests"), {
      timeField: "requestedAt",
      filter: status ? { status } : {},
      cursor,
      limit,
    }).catch(toInvalidCursorResponse(res));
    if (!page) return;

    const body: Page<DeletionRequest> = {
      items: page.docs.map((d) => ({
        id: d._id.toString(),
        userId: (d.userId as ObjectId).toString(),
        email: d.email ?? "",
        name: d.name ?? "",
        requestedAt: (d.requestedAt as Date).toISOString(),
        status: d.status,
        erasureStartedAt: d.erasureStartedAt
          ? new Date(d.erasureStartedAt).toISOString()
          : null,
        resolvedAt: d.resolvedAt ? new Date(d.resolvedAt).toISOString() : null,
        resolvedBy: d.resolvedBy ?? null,
        requestedBy: d.requestedBy ?? null,
        reason: d.reason ?? null,
      })),
      nextCursor: page.nextCursor,
    };
    res.json(body);
  },
);

const conflicts: Record<
  ErasureConflict | "in-progress",
  [number, ApiErrorCode, string]
> = {
  missing: [404, "DELETION_REQUEST_NOT_FOUND", "Deletion request not found."],
  resolved: [
    409,
    "DELETION_REQUEST_RESOLVED",
    "Deletion request has already been resolved.",
  ],
  "in-progress": [
    409,
    "DELETION_IN_PROGRESS",
    "Account deletion is already in progress.",
  ],
  "member-only": [
    409,
    "DELETION_MEMBER_ONLY",
    "Only member accounts can be deleted.",
  ],
  "photo-failed": [
    503,
    "DELETION_CLEANUP_FAILED",
    "Profile photo could not be deleted from storage. Please try again.",
  ],
  busy: [
    503,
    "SUBSCRIPTION_BUSY",
    "A subscription operation is in progress. Please try again.",
  ],
};

deletionRequestsRouter.post(
  "/deletion-requests/:id/approve",
  requireRole("owner"),
  authed(async (req, res) => {
    const requestId = toObjectId(String(req.params.id ?? ""));
    const conflict = requestId
      ? await eraseAccount(requestId, req.user)
      : "missing";
    if (conflict) {
      sendApiError(res, ...conflicts[conflict]);
      return;
    }
    res.json({ ok: true });
  }),
);

async function commitRejectionAudit(
  requestId: ObjectId,
  targetId: ObjectId,
  actorId: string,
): Promise<void> {
  const actor = toObjectId(actorId);
  const user = actor ? await userCollection().findOne({ _id: actor }) : null;
  await logAudit(
    { id: actorId, email: user?.email ?? null },
    "account-deletion-rejected",
    targetId.toHexString(),
    { deletionRequestId: requestId.toHexString() },
    null,
    requestId,
  );
  await db
    .collection("deletion_requests")
    .updateOne({ _id: requestId }, { $unset: { rejectionAuditPending: "" } });
}

deletionRequestsRouter.post(
  "/deletion-requests/:id/reject",
  requireRole("owner"),
  authed(async (req, res) => {
    const requestId = toObjectId(String(req.params.id ?? ""));
    if (!requestId) {
      sendApiError(res, ...conflicts.missing);
      return;
    }
    const requests = db.collection("deletion_requests");
    const request = await requests.findOne({ _id: requestId });
    if (!request) {
      sendApiError(res, ...conflicts.missing);
      return;
    }
    const targetId = request.userId as ObjectId;
    if (request.status === "rejected" && request.rejectionAuditPending) {
      await commitRejectionAudit(
        requestId,
        targetId,
        String(request.resolvedBy),
      );
      res.json({ ok: true });
      return;
    }
    if (request.status === "pending" && request.erasureStartedAt) {
      sendApiError(res, ...conflicts["in-progress"]);
      return;
    }
    if (request.status !== "pending") {
      sendApiError(res, ...conflicts.resolved);
      return;
    }
    try {
      await withAccountMutation(targetId, async () => {
        const rejected = await requests.findOneAndUpdate(
          { _id: requestId, status: "pending", erasureStartedAt: null },
          {
            $set: {
              status: "rejected",
              resolvedAt: new Date(),
              resolvedBy: req.user.id,
              rejectionAuditPending: true,
            },
          },
          { returnDocument: "after" },
        );
        const intent =
          rejected ??
          (await requests.findOne({
            _id: requestId,
            status: "rejected",
            rejectionAuditPending: true,
          }));
        if (!intent) {
          const existing = await requests.findOne({ _id: requestId });
          sendApiError(
            res,
            ...conflicts[
              existing?.erasureStartedAt ? "in-progress" : "resolved"
            ],
          );
          return;
        }
        await commitRejectionAudit(
          requestId,
          targetId,
          String(intent.resolvedBy),
        );
        res.json({ ok: true });
      });
    } catch (error) {
      if (error instanceof AccountUnavailableError) {
        const latest = await requests.findOne({ _id: requestId });
        sendApiError(
          res,
          ...conflicts[
            latest?.status === "pending" ? "in-progress" : "resolved"
          ],
        );
        return;
      }
      if (error instanceof SubscriptionLockTimeoutError) {
        sendApiError(res, ...conflicts.busy);
        return;
      }
      throw error;
    }
  }),
);
