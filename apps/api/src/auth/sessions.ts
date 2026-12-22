import { ObjectId } from "mongodb";
import {
  db,
  sessionCollection,
  userCollection,
  type UserDocument,
} from "../core/db.js";
import { redis } from "../core/redis.js";

export function isSessionRevoked(
  user: Pick<
    UserDocument,
    "sessionsValidAfter" | "sessionsValidAfterSessionId"
  >,
  session: { id: string; createdAt: Date },
): boolean {
  const cutoff = user.sessionsValidAfter;
  return (
    cutoff instanceof Date &&
    session.id !== user.sessionsValidAfterSessionId &&
    !(session.createdAt >= cutoff)
  );
}

/** Call under the user lifecycle lock to serialize cleanup with sign-in. */
export async function revokeUserSessions(
  userId: string,
  keep?: { id: string; token: string; expiresAt: Date },
): Promise<number> {
  const targetId = new ObjectId(userId);
  const cutoff = new Date();
  await userCollection().updateOne(
    { _id: targetId },
    keep
      ? {
          $max: { sessionsValidAfter: cutoff },
          $set: { sessionsValidAfterSessionId: keep.id },
        }
      : {
          $max: { sessionsValidAfter: cutoff },
          $unset: { sessionsValidAfterSessionId: "" },
        },
  );

  const sessions = sessionCollection();
  const filter = keep
    ? { userId: targetId, token: { $ne: keep.token } }
    : { userId: targetId };
  const listKey = `active-sessions-${userId}`;
  const references = await redis.get(listKey);
  const tokens = new Set<string>();
  const entries = references
    ? (JSON.parse(references) as { token: string; expiresAt: number }[])
    : [];
  for (const { token } of entries) {
    if (typeof token === "string" && token && token !== keep?.token)
      tokens.add(token);
  }
  for await (const session of sessions.find(filter, {
    projection: { token: 1 },
  })) {
    if (session.token) tokens.add(session.token);
  }
  // Keep the durable token inventory until Redis acknowledges cache cleanup.
  const expiresAt = keep?.expiresAt.getTime() ?? 0;
  const ttl = Math.ceil((expiresAt - Date.now()) / 1000);
  if (keep && ttl > 0) {
    if (tokens.size) await redis.del([...tokens]);
    await redis.set(
      listKey,
      JSON.stringify([{ token: keep.token, expiresAt }]),
      {
        expiration: { type: "EX", value: ttl },
      },
    );
  } else {
    await redis.del([listKey, ...tokens]);
  }
  const result = await sessions.deleteMany(filter);
  return result.deletedCount;
}

export async function clearEmailVerification(
  rawEmail: string,
  targetId: ObjectId,
): Promise<void> {
  const email = rawEmail.trim().toLowerCase();
  if (
    await userCollection().findOne(
      { email, _id: { $ne: targetId } },
      { projection: { _id: 1 } },
    )
  )
    return;
  const identifiers = [
    "email-verification",
    "sign-in",
    "forget-password",
    "change-email",
  ].map((type) => `${type}-otp-${email}`);
  await redis.del([
    `og:otp-attempts:${email}`,
    ...identifiers.map((id) => `verification:${id}`),
  ]);
  await db
    .collection("verification")
    .deleteMany({ identifier: { $in: identifiers } });
}
