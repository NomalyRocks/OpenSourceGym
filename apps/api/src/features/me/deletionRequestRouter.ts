import { Router } from "express";
import { ObjectId } from "mongodb";
import type { MyDeletionRequest } from "@opengym/shared";
import { db, isDuplicateKeyError, userCollection } from "../../core/db.js";
import { sendApiError } from "../../core/apiError.js";
import { accountMutation, authed, requireRole } from "../../core/middleware.js";
import { logAudit } from "../../core/audit.js";

export const deletionRequestRouter: Router = Router();

// Phase 5 — Data protection: member's own account deletion request status
deletionRequestRouter.get(
  "/deletion-request",
  requireRole("owner", "admin", "staff", "member"),
  authed(async (req, res) => {
    const requests = db.collection("deletion_requests");
    const userId = new ObjectId(req.user.id);
    const latest =
      (await requests.findOne({ userId, status: "pending" })) ??
      (await requests.findOne(
        { userId },
        { sort: { requestedAt: -1, _id: -1 } },
      ));
    const body: MyDeletionRequest = latest
      ? {
          status:
            latest.status === "pending"
              ? "pending"
              : latest.status === "rejected"
                ? "rejected"
                : "none",
          requestedAt: latest.requestedAt
            ? new Date(latest.requestedAt).toISOString()
            : null,
        }
      : { status: "none", requestedAt: null };
    res.json(body);
  }),
);

// Data protection: create an account deletion request — members may request only for their own account
deletionRequestRouter.post(
  "/deletion-request",
  requireRole("owner", "admin", "staff", "member"),
  accountMutation(async (req, res) => {
    const userId = new ObjectId(req.user.id);
    const live = await userCollection().findOne({ _id: userId });
    if (!live) {
      sendApiError(res, 401, "AUTH_REQUIRED", "Account is no longer active.");
      return;
    }
    if ((live.role ?? "member") !== "member") {
      sendApiError(
        res,
        403,
        "DELETION_MEMBER_ONLY",
        "Only member accounts can create a deletion request.",
      );
      return;
    }
    // This check does not guarantee uniqueness; the partial unique index on
    // deletion_requests does. Read-then-write is not atomic, so concurrent
    // requests could create two pending requests for one member. This precheck
    // is only a cheaper path for the common case.
    const existingPending = await db
      .collection("deletion_requests")
      .findOne({ userId, status: "pending" });
    if (existingPending) {
      sendApiError(
        res,
        409,
        "DELETION_ALREADY_PENDING",
        "You already have a pending deletion request.",
      );
      return;
    }
    try {
      await db.collection("deletion_requests").insertOne({
        userId,
        email: live.email,
        name: live.name,
        requestedAt: new Date(),
        status: "pending",
        resolvedAt: null,
        resolvedBy: null,
        requestedBy: null,
        reason: null,
      });
    } catch (err) {
      if (isDuplicateKeyError(err)) {
        sendApiError(
          res,
          409,
          "DELETION_ALREADY_PENDING",
          "You already have a pending deletion request.",
        );
        return;
      }
      throw err;
    }
    await logAudit(req.user, "account-deletion-requested");
    res.json({ ok: true });
  }),
);

// Data protection: withdraw a pending deletion request
deletionRequestRouter.delete(
  "/deletion-request",
  requireRole("owner", "admin", "staff", "member"),
  authed(async (req, res, next) => {
    const started = await db.collection("deletion_requests").findOne({
      userId: new ObjectId(req.user.id),
      status: "pending",
      erasureStartedAt: { $ne: null },
    });
    if (started) {
      sendApiError(
        res,
        404,
        "DELETION_NOT_PENDING",
        "No pending deletion request was found.",
      );
      return;
    }
    await withdrawPending(req, res, next);
  }),
);

const withdrawPending = accountMutation(async (req, res) => {
  const result = await db.collection("deletion_requests").deleteOne({
    userId: new ObjectId(req.user.id),
    status: "pending",
    erasureStartedAt: null,
  });
  if (result.deletedCount === 0) {
    sendApiError(
      res,
      404,
      "DELETION_NOT_PENDING",
      "No pending deletion request was found.",
    );
    return;
  }
  await logAudit(req.user, "account-deletion-cancelled");
  res.json({ ok: true });
});
