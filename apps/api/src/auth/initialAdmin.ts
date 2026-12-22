import { env } from "../core/env.js";

export const INITIAL_ADMIN_EMAIL = "admin@opengym.local";

/**
 * The development default keeps a local install usable against an empty database.
 */
export const DEV_INITIAL_ADMIN_PASSWORD = "admin1234";

/** Minimum for a new bootstrap credential on a network-accessible deployment. */
export const INITIAL_ADMIN_PASSWORD_MIN_LENGTH = 12;

export interface BootstrapProfile {
  nodeEnv: string;
  allowDevLan?: boolean;
}

export function requiresPrivateBootstrapCredential({
  nodeEnv,
  allowDevLan,
}: BootstrapProfile): boolean {
  return nodeEnv === "production" || allowDevLan === true;
}

/** Resolves the password used to create the first operator credential. */
export function resolveInitialAdminPassword(): string {
  return resolveInitialAdminPasswordFrom({
    nodeEnv: env.nodeEnv,
    allowDevLan: env.allowDevLan,
    supplied: env.initialAdminPassword,
  });
}

/** Pure form of {@link resolveInitialAdminPassword}, so tests can vary the environment. */
export function resolveInitialAdminPasswordFrom({
  nodeEnv,
  allowDevLan,
  supplied,
}: BootstrapProfile & { supplied: string | undefined }): string {
  if (!requiresPrivateBootstrapCredential({ nodeEnv, allowDevLan })) {
    return supplied ?? DEV_INITIAL_ADMIN_PASSWORD;
  }

  if (!supplied) {
    const where =
      nodeEnv === "production"
        ? "in production"
        : "when development LAN access is enabled";
    throw new Error(
      `INITIAL_ADMIN_PASSWORD must be set ${where} to create the initial owner credential. ` +
        "Set a new operator-chosen password and start the API again.",
    );
  }

  // Checked before the length rule so that copying the development password
  // into production reports the actual mistake instead of "too short".
  if (supplied === DEV_INITIAL_ADMIN_PASSWORD) {
    throw new Error(
      "INITIAL_ADMIN_PASSWORD must not be the development default.",
    );
  }

  if (supplied.length < INITIAL_ADMIN_PASSWORD_MIN_LENGTH) {
    throw new Error(
      `INITIAL_ADMIN_PASSWORD must be at least ${INITIAL_ADMIN_PASSWORD_MIN_LENGTH} characters.`,
    );
  }

  return supplied;
}

// The initial setup account uses this internal sentinel to avoid reserving a
// phone number that could belong to a real member. Only the email and phone
// match in the startup hook accepts this value.
export const INITIAL_ADMIN_PHONE = "-";

let seedInProgress = false;

/**
 * The sentinel phone is accepted only by the internal seed call that runs before
 * the server starts listening. An HTTP client that knows the email and phone
 * values cannot activate this scope.
 */
export async function runAsInitialAdminSeed<T>(
  operation: () => Promise<T>,
): Promise<T> {
  if (seedInProgress) {
    throw new Error("Initial admin seed is already running.");
  }
  seedInProgress = true;
  try {
    return await operation();
  } finally {
    seedInProgress = false;
  }
}

export function isInitialAdminSeedInput(
  email: unknown,
  phone: unknown,
): boolean {
  return (
    seedInProgress &&
    email === INITIAL_ADMIN_EMAIL &&
    phone === INITIAL_ADMIN_PHONE
  );
}
