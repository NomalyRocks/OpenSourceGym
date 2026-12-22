import type { Account, InternalAdapter, Verification } from "better-auth";
import { APIError } from "better-auth/api";
import type { UserDocument } from "../core/db.js";

type WithAccount = <T>(
  userId: string,
  work: (user: UserDocument, assertOwned: () => Promise<void>) => Promise<T>,
) => Promise<T>;

interface CredentialProof {
  userId: string;
  accountId: string;
  passwordVersion: string;
}

function credentialProof(account: Account): CredentialProof | undefined {
  if (!account.password) return;
  return {
    userId: account.userId,
    accountId: account.id,
    // Better Auth generates a new salted hash on each password write. Treat
    // that existing value as an opaque, request-local credential version.
    passwordVersion: account.password,
  };
}

function credentialsChanged(): APIError {
  return new APIError("UNAUTHORIZED", {
    code: "INVALID_EMAIL_OR_PASSWORD",
    message: "Credentials changed. Sign in again.",
  });
}

/** Distinguish the library's pending login challenge from its OTP/counter. */
function isPendingMfaLogin(identifier: string): boolean {
  return (
    identifier.startsWith("2fa-") &&
    !identifier.startsWith("2fa-attempts-") &&
    !identifier.startsWith("2fa-otp-")
  );
}

/**
 * Better Auth verifies password proof before calling createSession. Recheck
 * the exact credential version under the same guard used for password writes.
 * Reset proof consumption stays in Better Auth; its standalone Mongo
 * revocation and durable credential write are performed under one guard.
 */
export function guardCredentialTransitions(
  adapter: InternalAdapter,
  path: string | undefined,
  withAccount: WithAccount,
  revokeSessions: (userId: string) => Promise<unknown>,
): Partial<InternalAdapter> {
  const signIn = path === "/sign-in/email";
  const changePassword = path === "/change-password";
  const resetPassword =
    path === "/reset-password" || path === "/email-otp/reset-password";
  let proof: CredentialProof | undefined;
  let pendingMfaProof: Verification | undefined;
  let revokeOnChange = false;

  async function assertCurrentCredential(userId: string): Promise<void> {
    const current = await adapter.findCredentialAccount(userId);
    if (
      proof?.userId !== userId ||
      current?.id !== proof.accountId ||
      current.password !== proof.passwordVersion
    )
      throw credentialsChanged();
  }

  const guarded: Partial<InternalAdapter> = {
    createSession: (...args) =>
      withAccount(args[0], async (user, assertOwned) => {
        if (signIn || changePassword) await assertCurrentCredential(args[0]);
        if (pendingMfaProof) {
          const issued = new Date(pendingMfaProof.createdAt).getTime();
          if (
            pendingMfaProof.value !== args[0] ||
            !Number.isFinite(issued) ||
            (user.sessionsValidAfter &&
              issued <= user.sessionsValidAfter.getTime())
          )
            throw credentialsChanged();
        }
        await assertOwned();
        return adapter.createSession(...args);
      }),
  };

  if (signIn) {
    guarded.findUserByEmail = async (...args) => {
      const account = await adapter.findUserByEmail(...args);
      if (args[1]?.includeAccounts) {
        const credential = account?.accounts.find(
          (item) =>
            item.providerId === "credential" &&
            item.accountId === account.user.id,
        );
        proof = credential ? credentialProof(credential) : undefined;
      }
      return account;
    };
    guarded.createVerificationValue = (data) =>
      !isPendingMfaLogin(data.identifier)
        ? adapter.createVerificationValue(data)
        : withAccount(data.value, async (_user, assertOwned) => {
            await assertCurrentCredential(data.value);
            await assertOwned();
            return adapter.createVerificationValue(data);
          });
  }

  if (path?.startsWith("/two-factor/")) {
    guarded.consumeVerificationValue = async (identifier) => {
      const consumed = await adapter.consumeVerificationValue(identifier);
      if (consumed && isPendingMfaLogin(identifier)) pendingMfaProof = consumed;
      return consumed;
    };
  }

  if (resetPassword) {
    // The upstream call happens before createAccount/updatePassword. Those
    // methods now do revocation and the write together, without an unlock in
    // between. If cache cleanup fails, the old password write never proceeds.
    guarded.deleteUserSessions = async () => {};
    guarded.updatePassword = (userId, password) =>
      withAccount(userId, async (_user, assertOwned) => {
        await revokeSessions(userId);
        await assertOwned();
        await adapter.updatePassword(userId, password);
      });
    guarded.createAccount = (account) =>
      withAccount(account.userId, async (_user, assertOwned) => {
        if (await adapter.findCredentialAccount(account.userId))
          throw credentialsChanged();
        await revokeSessions(account.userId);
        await assertOwned();
        return adapter.createAccount(account);
      });
  }

  if (changePassword) {
    guarded.findCredentialAccount = async (userId) => {
      const account = await adapter.findCredentialAccount(userId);
      proof = account ? credentialProof(account) : undefined;
      return account;
    };
    guarded.deleteUserSessions = async () => {
      revokeOnChange = true;
    };
    guarded.updateAccount = (id, data) => {
      if (!proof || proof.accountId !== id) throw credentialsChanged();
      const { userId } = proof;
      return withAccount(userId, async (_user, assertOwned) => {
        await assertCurrentCredential(userId);
        if (revokeOnChange) await revokeSessions(userId);
        await assertOwned();
        const updated = await adapter.updateAccount(id, data);
        proof = credentialProof(updated);
        return updated;
      });
    };
  }
  return guarded;
}
