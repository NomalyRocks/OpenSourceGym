import type { TFunction } from "i18next";
import type { ApiErrorCode } from "@opengym/shared";
import { ApiError } from "../lib/api";
import type { MobileTranslationKey } from "./resources";

const codeMessages = {
  AUTH_REQUIRED: "A session is required.",
  FORBIDDEN: "You are not authorized for this operation.",
  INTERNAL_ERROR: "An unexpected error occurred. Please try again.",
  PASSWORD_CHANGE_REQUIRED: "You must change your password before continuing.",
  PAYLOAD_TOO_LARGE: "The photo can be up to 10 MB.",
  AUTH_BODY_TOO_LARGE: "The authentication request is too large.",
  INITIAL_PASSWORD_CHANGE_NOT_REQUIRED:
    "An initial password change is not required.",
  PASSWORD_UNCHANGED: "The new password must differ from the current password.",
  PROFILE_PHOTO_MISSING: "No photo data was provided.",
  PROFILE_PHOTO_INVALID: "The selected file is not a valid photo.",
  PROFILE_PHOTO_BUSY: "A photo operation is in progress. Please try again.",
  PROFILE_PHOTO_RATE_LIMITED:
    "You have made too many photo requests. Please wait a moment.",
  PROFILE_PHOTO_UNAVAILABLE:
    "The profile photo service is currently unavailable.",
  INVALID_REQUEST: "Invalid request.",
  RATE_LIMITED: "Too many requests. Please wait a moment.",
  INVALID_QR: "Invalid QR code. Scan the code on the turnstile again.",
  SHARING_BLOCKED:
    "Unusual activity was detected on your account. Entry is temporarily blocked. Please contact reception.",
  MOCK_LOCATION:
    "A mock location was detected. Try again using your real location.",
  UNKNOWN_DEVICE:
    "This turnstile is no longer registered. Please contact reception.",
  NO_ACTIVE_SUBSCRIPTION:
    "You do not have an active subscription. Please contact gym reception.",
  LOCATION_REQUIRED:
    "Your location could not be obtained. Grant location permission and try again.",
  OUT_OF_RANGE:
    "You do not appear to be at the gym. Entry is only available at the gym.",
  DEVICE_OFFLINE: "The turnstile is offline. Please contact reception.",
  ALREADY_INSIDE:
    "You are already recorded as inside. Use the exit turnstile before entering again.",
  ENTRY_COOLDOWN:
    "You have just passed through. Please wait a moment before scanning again.",
  NOT_INSIDE:
    "You are not recorded as having entered the gym, so the exit turnstile cannot open. Please contact reception.",
  GYM_LOCATION_UNSET:
    "Entry is unavailable because the gym location is not configured. Please contact reception.",
  NOT_ALLOWED_AT_GYM:
    "Your membership does not include this gym. Please contact reception.",
  GYM_INACTIVE:
    "This gym is currently closed for entry. Please contact reception.",
  FREEZE_DISABLED: "Membership freezing is not available right now.",
  FREEZE_LIMIT_REACHED: "You have no freezes left this year.",
  ALREADY_FROZEN: "Your membership is already frozen.",
  NOT_FROZEN: "Your membership is not frozen.",
  NO_ACTIVE_PERIOD:
    "You need a running membership period to freeze your membership.",
  SUBSCRIPTION_CANCELLING: "This subscription period is being cancelled.",
  SUBSCRIPTION_BUSY:
    "Your membership is being updated. Please try again in a moment.",
  BANNED: "Your membership is banned. Please contact reception.",
  MEMBER_BANNED: "Unban the member before changing their role.",
  MEMBER_FROZEN: "End the member's freeze before changing their role.",
  LOCAL_FILE_READ_FAILED: "The selected photo could not be read.",
  DELETION_IN_PROGRESS: "Account deletion is already in progress.",
  DELETION_PENDING:
    "Resolve the member's deletion request before changing their role.",
  DELETION_MEMBER_ONLY: "Account deletion applies only to members.",
  DELETION_ALREADY_PENDING: "You already have a pending deletion request.",
  DELETION_NOT_PENDING: "No pending deletion request was found.",
  INVALID_PHONE_NUMBER: "Enter a valid phone number.",
  PHONE_ALREADY_EXISTS:
    "An account is already registered with this phone number.",
} satisfies Partial<
  Record<ApiErrorCode | "LOCAL_FILE_READ_FAILED", MobileTranslationKey>
>;

export function errorMessage(
  error: unknown,
  t: TFunction,
  fallback: MobileTranslationKey,
): string {
  if (error instanceof ApiError && error.code) {
    const key = codeMessages[error.code as keyof typeof codeMessages];
    if (key) return t(key);
  }
  return t(fallback);
}
