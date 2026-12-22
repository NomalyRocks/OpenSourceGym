import type { Db, ObjectId } from "mongodb";
import { logAudit } from "../../core/audit.js";
import { db } from "../../core/db.js";
import { paymentCollection, type PaymentDocument } from "./paymentStore.js";

async function hasLegacyPaymentAudit(
  payment: PaymentDocument,
  action: "payment-recorded" | "payment-voided",
  database: Db,
): Promise<boolean> {
  if (payment.balanceMinorAfter !== undefined) return false;
  return Boolean(
    await database.collection("audit_logs").findOne(
      {
        gymId: payment.gymId,
        action,
        "details.paymentId": payment._id.toHexString(),
      },
      { projection: { _id: 1 } },
    ),
  );
}

/** Project an immutable ledger event and acknowledge the intent only after it exists. */
export async function publishPaymentRecordedAudit(
  payment: PaymentDocument,
  database: Db = db,
  actorEmail: string | null = null,
  legacyBalanceMinor?: number,
  assertOwned?: () => Promise<void>,
): Promise<void> {
  if (!payment.userId) return;
  const pending = payment.paymentAuditPending;
  if (!pending && payment.balanceMinorAfter !== undefined) {
    // Rows written before intent tracking may still need the original replay repair.
    // The idempotent upsert below is also safe if a present-day row was acknowledged.
  }
  if (!(await hasLegacyPaymentAudit(payment, "payment-recorded", database))) {
    await assertOwned?.();
    const balanceMinor = payment.balanceMinorAfter ?? legacyBalanceMinor;
    await logAudit(
      { id: payment.recordedBy, email: actorEmail },
      "payment-recorded",
      payment.userId,
      {
        paymentId: payment._id.toHexString(),
        subscriptionId: payment.subscriptionId.toHexString(),
        amountMinor: payment.amountMinor,
        currency: payment.currency,
        method: payment.method,
        packageName: payment.packageName,
        ...(payment.packageId !== undefined
          ? {
              packageId: payment.packageId?.toHexString() ?? null,
              custom: payment.packageId === null,
            }
          : {}),
        ...(balanceMinor !== undefined ? { balanceMinor } : {}),
      },
      payment.gymId,
      payment._id,
      database,
      payment.paidAt,
    );
  }
  if (pending) {
    await assertOwned?.();
    await paymentCollection(database).updateOne(
      { _id: payment._id, userId: payment.userId, paymentAuditPending: true },
      { $unset: { paymentAuditPending: "" } },
    );
  }
}

export async function publishPaymentVoidAudit(
  payment: PaymentDocument,
  auditId: ObjectId,
  database: Db = db,
  actorEmail: string | null = null,
  assertOwned?: () => Promise<void>,
): Promise<void> {
  if (!payment.userId || !payment.void) return;
  const voided = payment.void;
  if (!(await hasLegacyPaymentAudit(payment, "payment-voided", database))) {
    await assertOwned?.();
    await logAudit(
      { id: voided.by, email: actorEmail },
      "payment-voided",
      payment.userId,
      {
        paymentId: payment._id.toHexString(),
        subscriptionId: payment.subscriptionId.toHexString(),
        amountMinor: payment.amountMinor,
        currency: payment.currency,
        reason: voided.reason,
      },
      payment.gymId,
      auditId,
      database,
      voided.at,
    );
  }
  if (voided.auditPending) {
    await assertOwned?.();
    await paymentCollection(database).updateOne(
      { _id: payment._id, userId: payment.userId, "void.auditId": auditId },
      { $unset: { "void.auditPending": "" } },
    );
  }
}
