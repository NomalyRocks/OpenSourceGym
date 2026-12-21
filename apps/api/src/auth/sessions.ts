import { ObjectId } from "mongodb";
import { db, sessionCollection, userCollection } from "../core/db.js";
import { redis } from "../core/redis.js";

export async function revokeUserSessions(userId: string): Promise<number> {
  const targetId = new ObjectId(userId);
  const sessions = sessionCollection();
  const listKey = `active-sessions-${userId}`;
  const references = await redis.get(listKey);
  const tokens = new Set<string>();
  if (references) {
    for (const { token } of JSON.parse(references) as { token: string }[]) {
      if (typeof token === "string" && token) tokens.add(token);
    }
  }
  for await (const session of sessions.find(
    { userId: targetId },
    { projection: { token: 1 } },
  )) {
    if (session.token) tokens.add(session.token);
  }
  // Keep the durable token inventory until Redis acknowledges cache cleanup.
  await redis.del([listKey, ...tokens]);
  const result = await sessions.deleteMany({ userId: targetId });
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
