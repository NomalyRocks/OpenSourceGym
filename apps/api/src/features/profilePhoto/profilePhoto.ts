import {
  mongoWriteOutcomeUnknown,
  withAccountMutation,
} from "../../core/accountLifecycle.js";
import { randomUUID } from "node:crypto";
import {
  DeleteObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { ObjectId } from "mongodb";
import sharp from "sharp";
import { db, userCollection } from "../../core/db.js";
import { env } from "../../core/env.js";
import { redis } from "../../core/redis.js";
import {
  SubscriptionLockTimeoutError,
  withRedisLock,
} from "../subscriptions/subscriptions.js";

const MAX_INPUT_PIXELS = 40_000_000;
const PROFILE_PHOTO_SIZE = 1024;
const PROFILE_PHOTO_LOCK_TTL_MS = 30_000;
// BetterAuth rate limiting covers only /api/auth/*; because image processing
// (sharp, CPU) and R2 PUT (billable class-A operation) are costly, the upload
// endpoint has a separate per-user limit.
const PROFILE_PHOTO_UPLOADS_PER_WINDOW = 10;
const PROFILE_PHOTO_RATE_WINDOW_SECONDS = 3600;

const inputFormats = new Map([
  ["image/jpeg", "jpeg"],
  ["image/png", "png"],
  ["image/webp", "webp"],
]);

export class ProfilePhotoInputError extends Error {}
export class ProfilePhotoConfigError extends Error {}
export class ProfilePhotoBusyError extends Error {}
export class ProfilePhotoRateLimitError extends Error {}

interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucketName: string;
  publicBaseUrl: string;
}

let r2Client: S3Client | null = null;
let r2UploadClient: S3Client | null = null;

/** A PUT that has not produced an object by now never will. */
const UPLOAD_INTENT_STALE_MS = 60 * 60_000;

function profilePhotoUploadIntents() {
  return db.collection<{
    _id: string;
    userId: string;
    confirmed: boolean;
    createdAt: Date;
  }>("profile_photo_uploads");
}

function getR2Config(): R2Config {
  const { accountId, accessKeyId, secretAccessKey, bucketName, publicBaseUrl } =
    env.r2;
  if (
    !accountId ||
    !accessKeyId ||
    !secretAccessKey ||
    !bucketName ||
    !publicBaseUrl
  ) {
    throw new ProfilePhotoConfigError(
      "R2 profile photo configuration is incomplete.",
    );
  }
  let parsedPublicUrl: URL;
  try {
    parsedPublicUrl = new URL(publicBaseUrl);
  } catch {
    throw new ProfilePhotoConfigError(
      "R2_PUBLIC_BASE_URL must be a valid URL.",
    );
  }
  if (!["http:", "https:"].includes(parsedPublicUrl.protocol)) {
    throw new ProfilePhotoConfigError(
      "R2_PUBLIC_BASE_URL must use HTTP or HTTPS.",
    );
  }
  return {
    accountId,
    accessKeyId,
    secretAccessKey,
    bucketName,
    publicBaseUrl: parsedPublicUrl.toString(),
  };
}

/** A request R2 never answers would otherwise block the member until restart. */
const R2_TIMEOUTS = {
  connectionTimeout: 5_000,
  requestTimeout: 30_000,
  throwOnRequestTimeout: true,
};

function getR2Client(config: R2Config, uploading = false): S3Client {
  const options = {
    region: "auto",
    endpoint: `https://${config.accountId}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
    requestHandler: R2_TIMEOUTS,
  };
  if (uploading) {
    // One PUT per intent makes an observed object sufficient to settle it.
    return (r2UploadClient ??= new S3Client({ ...options, maxAttempts: 1 }));
  }
  return (r2Client ??= new S3Client(options));
}

export function assertProductionProfilePhotoConfig(): void {
  if (env.nodeEnv === "production") getR2Config();
}

/**
 * Object key for a newly uploaded photo. Never derived from anything stable:
 * every upload, including a replacement, must land on a fresh key so the
 * previous public URL stops resolving. The bucket is served publicly with no
 * signature and no expiry, so reusing the key would leave every link ever
 * shared pointing at whatever the member uploads next.
 */
export function profilePhotoObjectKey(userId: string): string {
  return `profile-photos/${userId}/${randomUUID()}.jpg`;
}

export function buildProfilePhotoUrl(
  key: unknown,
  updatedAt: unknown,
): string | null {
  if (typeof key !== "string" || !env.r2.publicBaseUrl) return null;
  const base = env.r2.publicBaseUrl.replace(/\/+$/, "");
  const encodedKey = key.split("/").map(encodeURIComponent).join("/");
  const timestamp =
    updatedAt instanceof Date
      ? updatedAt.getTime()
      : typeof updatedAt === "string" || typeof updatedAt === "number"
        ? new Date(updatedAt).getTime()
        : Number.NaN;
  const version = Number.isFinite(timestamp) ? String(timestamp) : "0";
  return `${base}/${encodedKey}?v=${version}`;
}

export async function processProfilePhoto(
  input: Buffer,
  declaredContentType: string,
): Promise<Buffer> {
  const contentType = declaredContentType
    .split(";", 1)[0]
    ?.trim()
    .toLowerCase();
  const expectedFormat = contentType
    ? inputFormats.get(contentType)
    : undefined;
  if (!expectedFormat) {
    throw new ProfilePhotoInputError(
      "Only JPEG, PNG, or WebP images can be uploaded.",
    );
  }
  if (input.length === 0) {
    throw new ProfilePhotoInputError("Photo data cannot be empty.");
  }

  try {
    const source = sharp(input, {
      failOn: "warning",
      limitInputPixels: MAX_INPUT_PIXELS,
      animated: false,
    });
    const metadata = await source.metadata();
    if (metadata.format !== expectedFormat) {
      throw new ProfilePhotoInputError(
        "File content does not match the declared image format.",
      );
    }
    if ((metadata.pages ?? 1) > 1) {
      throw new ProfilePhotoInputError("Animated images are not supported.");
    }

    return await source
      .autoOrient()
      .resize(PROFILE_PHOTO_SIZE, PROFILE_PHOTO_SIZE, {
        fit: "cover",
        position: "centre",
      })
      .flatten({ background: "#101211" })
      .jpeg({ quality: 85, progressive: true })
      .toBuffer();
  } catch (error) {
    if (error instanceof ProfilePhotoInputError) throw error;
    throw new ProfilePhotoInputError(
      "Image could not be processed. Select a valid photo.",
    );
  }
}

async function putProfilePhotoObject(key: string, body: Buffer): Promise<void> {
  const config = getR2Config();
  await getR2Client(config, true).send(
    new PutObjectCommand({
      Bucket: config.bucketName,
      Key: key,
      Body: body,
      ContentType: "image/jpeg",
      CacheControl: "public, max-age=300",
    }),
  );
}

async function deleteProfilePhotoObject(key: string): Promise<void> {
  const config = getR2Config();
  await getR2Client(config).send(
    new DeleteObjectCommand({ Bucket: config.bucketName, Key: key }),
  );
}

async function withProfilePhotoLock<T>(
  userId: string,
  operation: (assertOwned: () => Promise<void>) => Promise<T>,
): Promise<T> {
  try {
    return await withRedisLock(
      `og:lock:profile-photo:${userId}`,
      PROFILE_PHOTO_LOCK_TTL_MS,
      0,
      operation,
    );
  } catch (error) {
    if (error instanceof SubscriptionLockTimeoutError) {
      throw new ProfilePhotoBusyError(
        "Another profile photo operation is in progress.",
      );
    }
    throw error;
  }
}

export async function enforceProfilePhotoRateLimit(
  userId: string,
): Promise<void> {
  const key = `og:rl:profile-photo:${userId}`;
  const count = await redis.incr(key);
  // NX: write the TTL only if absent; if a crash occurs between incr and expire,
  // the next request repairs the key so it does not persist indefinitely.
  await redis.expire(key, PROFILE_PHOTO_RATE_WINDOW_SECONDS, "NX");
  if (count > PROFILE_PHOTO_UPLOADS_PER_WINDOW) {
    throw new ProfilePhotoRateLimitError(
      "Too many photo upload attempts. Please try again later.",
    );
  }
}

export async function storeUserProfilePhoto(
  userId: string,
  input: Buffer,
  contentType: string,
): Promise<string> {
  getR2Config();
  return withAccountMutation(userId, async () => {
    await enforceProfilePhotoRateLimit(userId);
    const processed = await processProfilePhoto(input, contentType);
    return withProfilePhotoLock(userId, async (assertOwned) => {
      const users = userCollection();
      const objectId = new ObjectId(userId);
      const user = await users.findOne(
        { _id: objectId },
        { projection: { profilePhotoKey: 1 } },
      );
      if (!user) throw new Error("User not found.");

      const existingKey = user.profilePhotoKey ?? null;
      // A REPLACEMENT GETS A NEW KEY. Overwriting the object in place left the URL
      // unchanged, so anyone who had ever seen it — the bucket serves it publicly,
      // with no signature and no expiry — kept a working link to whatever the
      // member uploaded next. The `?v=` timestamp is a cache-buster, not access
      // control: the bare key still resolves.
      const key = profilePhotoObjectKey(userId);
      const updatedAt = new Date();
      await assertOwned();
      const intents = profilePhotoUploadIntents();
      await intents.insertOne({
        _id: key,
        userId,
        confirmed: false,
        createdAt: updatedAt,
      });
      await putProfilePhotoObject(key, processed);
      await intents.updateOne({ _id: key }, { $set: { confirmed: true } });

      try {
        await assertOwned();
        const result = await users.updateOne(
          { _id: objectId },
          { $set: { profilePhotoKey: key, profilePhotoUpdatedAt: updatedAt } },
        );
        if (result.matchedCount !== 1) throw new Error("User not found.");
      } catch (error) {
        if (mongoWriteOutcomeUnknown(error)) throw error;
        // The row still points at the old object, so the new one is now an orphan.
        try {
          await deleteProfilePhotoObject(key);
          await intents.deleteOne({ _id: key });
        } catch (rollbackError) {
          console.error(
            "New profile photo rollback deletion failed",
            rollbackError,
          );
        }
        throw error;
      }

      // Only after the row commits: deleting first would leave the member with a
      // broken photo if the write failed. A failure here costs an orphaned object,
      // never a broken profile, so it is logged rather than surfaced.
      if (existingKey && existingKey !== key) {
        try {
          await deleteProfilePhotoObject(existingKey);
        } catch (error) {
          console.error("Previous profile photo deletion failed", error);
        }
      }

      await intents.deleteOne({ _id: key });
      return buildProfilePhotoUrl(key, updatedAt)!;
    });
  });
}

export async function removeUserProfilePhoto(userId: string): Promise<void> {
  await withAccountMutation(userId, () =>
    withProfilePhotoLock(userId, async () => {
      const users = userCollection();
      const objectId = new ObjectId(userId);
      const user = await users.findOne(
        { _id: objectId },
        { projection: { profilePhotoKey: 1 } },
      );
      if (!user?.profilePhotoKey) return;

      // DELIBERATELY THE OPPOSITE ORDER from storeUserProfilePhoto, which deletes
      // only after the row commits. There the risk being avoided is a member left
      // with a broken photo; here the whole point of the operation is that the
      // object stops being served, and the bucket is public with no signature and
      // no expiry. Unsetting first and then failing to delete would report success
      // while leaving the photo permanently retrievable by anyone who has the URL.
      // The residual failure mode is the mild one: a delete that succeeds and an
      // update that throws leaves the row pointing at a key that 404s, which the
      // next retry of this same call repairs.
      await deleteProfilePhotoObject(user.profilePhotoKey);
      const result = await users.updateOne(
        { _id: objectId },
        { $unset: { profilePhotoKey: "", profilePhotoUpdatedAt: "" } },
      );
      if (result.matchedCount !== 1) throw new Error("User not found.");
    }),
  );
}

export async function deleteUserProfilePhotoForAccountDeletion(
  userId: string,
): Promise<void> {
  if (!/^[0-9a-f]{24}$/.test(userId)) {
    throw new Error("Account deletion requires a canonical user id.");
  }
  const prefix = `profile-photos/${userId}/`;
  await withProfilePhotoLock(userId, async (assertOwned) => {
    const user = await userCollection().findOne(
      { _id: new ObjectId(userId) },
      { projection: { profilePhotoKey: 1 } },
    );
    const intents = profilePhotoUploadIntents();
    const outstanding = await intents.find({ userId }).toArray();
    // Judged before listing, so an object landing meanwhile is still listed.
    const staleBefore = Date.now() - UPLOAD_INTENT_STALE_MS;
    if (
      !outstanding.length &&
      !user?.profilePhotoKey &&
      !Object.values(env.r2).some(Boolean)
    )
      return;

    const config = getR2Config();
    const client = getR2Client(config);
    const keys = new Set<string>();
    if (user?.profilePhotoKey && !user.profilePhotoKey.startsWith(prefix)) {
      keys.add(user.profilePhotoKey);
    }

    // Finish listing before deleting so pagination sees a stable key set.
    let token: string | undefined;
    do {
      await assertOwned();
      const page = await client.send(
        new ListObjectsV2Command({
          Bucket: config.bucketName,
          Prefix: prefix,
          ContinuationToken: token,
        }),
      );
      for (const { Key } of page.Contents ?? []) {
        if (Key?.startsWith(prefix)) keys.add(Key);
      }
      token = page.NextContinuationToken;
      if (page.IsTruncated && !token) {
        throw new Error(
          "Profile photo listing did not return a continuation token.",
        );
      }
    } while (token);

    let unresolved = false;
    for (const intent of outstanding) {
      if (!intent.confirmed && !keys.has(intent._id)) {
        if (intent.createdAt.getTime() < staleBefore) {
          await intents.deleteOne({ _id: intent._id });
        } else {
          unresolved = true;
        }
        continue;
      }
      await intents.updateOne(
        { _id: intent._id },
        { $set: { confirmed: true } },
      );
      keys.add(intent._id);
    }

    for (const key of keys) {
      await assertOwned();
      await deleteProfilePhotoObject(key);
      await intents.deleteOne({ _id: key, confirmed: true });
    }
    if (unresolved)
      throw new Error("A profile photo upload has not been reconciled.");
  });
}
