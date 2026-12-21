import { ObjectId } from "mongodb";
import { auth } from "./auth.js";
import { userCollection } from "../core/db.js";
import { env } from "../core/env.js";
import { withRedisLock } from "../core/redisLock.js";
import {
  DEV_INITIAL_ADMIN_PASSWORD,
  INITIAL_ADMIN_EMAIL,
  INITIAL_ADMIN_PHONE,
  resolveInitialAdminPassword,
  runAsInitialAdminSeed,
} from "./initialAdmin.js";

export { INITIAL_ADMIN_EMAIL } from "./initialAdmin.js";

const unfinishedSeed = {
  email: INITIAL_ADMIN_EMAIL,
  role: "member" as const,
  phone: INITIAL_ADMIN_PHONE,
  $or: [{ emailVerified: false }, { emailVerified: { $exists: false } }],
};

/** Creates the first owner or finishes upgrading an existing bootstrap account. */
export async function seedInitialAdmin(): Promise<void> {
  const users = userCollection();
  await withRedisLock(
    "og:lock:owner-role",
    10_000,
    3_000,
    async (assertOwned) => {
      if (await users.findOne({ role: "owner" }, { projection: { _id: 1 } }))
        return;

      const existing = await users.findOne({ email: INITIAL_ADMIN_EMAIL });
      if (existing?.role === "admin") {
        await assertOwned();
        const result = await users.updateOne(
          { _id: existing._id, email: INITIAL_ADMIN_EMAIL, role: "admin" },
          { $set: { role: "owner" }, $unset: { gymIds: "" } },
        );
        if (result.matchedCount !== 1) throwSeedChanged();
        console.log(
          `[seed] Upgraded ${INITIAL_ADMIN_EMAIL} to owner. The existing password is kept.`,
        );
        return;
      }
      if (
        existing &&
        (existing.role !== "member" ||
          existing.phone !== INITIAL_ADMIN_PHONE ||
          (existing.emailVerified !== undefined &&
            existing.emailVerified !== false))
      ) {
        throw new Error(
          `Cannot seed an owner because ${INITIAL_ADMIN_EMAIL} is assigned to an incompatible account. Restore an owner or resolve the conflicting account before restarting the API.`,
        );
      }

      let targetId: ObjectId;
      if (existing) {
        targetId = existing._id;
        // Standalone Mongo can retain the user if signup stopped before writing
        // the credential. Complete that write only if the credential is missing.
        const { internalAdapter, password } = await auth.$context;
        const credential = await internalAdapter.findCredentialAccount(
          targetId.toHexString(),
        );
        if (!credential?.password) {
          const hash = await password.hash(resolveInitialAdminPassword());
          await assertOwned();
          if (credential) {
            await internalAdapter.updateAccount(credential.id, {
              password: hash,
            });
          } else {
            await internalAdapter.linkAccount({
              userId: targetId.toHexString(),
              accountId: targetId.toHexString(),
              providerId: "credential",
              password: hash,
            });
          }
        }
      } else {
        const password = resolveInitialAdminPassword();
        const created = await runAsInitialAdminSeed(() =>
          auth.api.signUpEmail({
            body: {
              email: INITIAL_ADMIN_EMAIL,
              password,
              name: "Gym Administrator",
              firstName: "Gym",
              lastName: "Administrator",
              phone: INITIAL_ADMIN_PHONE,
              dataProcessingAccepted: true,
              privacyAccepted: true,
            },
          }),
        );
        targetId = new ObjectId(created.user.id);
      }

      await assertOwned();
      const result = await users.updateOne(
        { _id: targetId, ...unfinishedSeed },
        {
          $set: {
            role: "owner",
            mustChangePassword: true,
            emailVerified: true,
          },
          $unset: { gymIds: "" },
        },
      );
      if (result.matchedCount !== 1) throwSeedChanged();
      console.log(
        `[seed] Initial owner ready: ${INITIAL_ADMIN_EMAIL}. A password change is required at first sign-in.`,
      );
    },
  );
}

function throwSeedChanged(): never {
  throw new Error(
    "The initial owner account changed during setup. Check its role and restart the API.",
  );
}

export async function warnIfUsingDefaultAdminPassword(): Promise<void> {
  if (env.nodeEnv === "production") return;
  const user = await userCollection().findOne(
    { email: INITIAL_ADMIN_EMAIL, role: "owner" },
    { projection: { _id: 1 } },
  );
  if (!user) return;
  const { internalAdapter, password } = await auth.$context;
  const credential = await internalAdapter.findCredentialAccount(
    user._id.toHexString(),
  );
  if (
    credential?.password &&
    (await password.verify({
      hash: credential.password,
      password: DEV_INITIAL_ADMIN_PASSWORD,
    }))
  ) {
    console.warn(
      "[seed] The initial owner is using the built-in development password. Change it before allowing access from other machines.",
    );
  }
}
