import { z } from "zod";
import { legalDocumentUrlSchema } from "../features/settings/legalUrl.js";
import {
  GEOFENCE_RADIUS_M_DEFAULT,
  GEOFENCE_RADIUS_M_MAX,
  GEOFENCE_RADIUS_M_MIN,
} from "../lib/geo.js";

const withId = <T extends z.ZodType>(schema: T, id: string): T =>
  schema.meta({ id }) as T;

export const pageSchema = <T extends z.ZodType>(itemSchema: T) =>
  z.object({
    items: z.array(itemSchema),
    nextCursor: z.string().nullable().meta({
      description:
        "Pass this as the cursor query parameter for the next page; null on the last page",
    }),
  });

export const roleSchema = withId(
  z.enum(["owner", "admin", "staff", "member"]),
  "Role",
);

export const objectIdSchema = z
  .string()
  .regex(/^[a-f\d]{24}$/i)
  .meta({ description: "MongoDB ObjectId (24 hexadecimal characters)" });

export const isoDateTimeSchema = z.iso.datetime().meta({
  description: "ISO 8601 timestamp",
});

export const apiErrorSchema = withId(
  z.object({
    code: z.string(),
    message: z.string(),
  }),
  "ApiError",
);

export const okSchema = withId(z.object({ ok: z.literal(true) }), "Ok");

export const publicUserSchema = withId(
  z.object({
    id: objectIdSchema,
    name: z.string(),
    email: z.email(),
    firstName: z.string(),
    lastName: z.string(),
    phone: z.string(),
    role: roleSchema,
    gymIds: z.array(objectIdSchema),
    emailVerified: z.boolean(),
    twoFactorEnabled: z.boolean(),
    profilePhotoUrl: z.url().nullable(),
    createdAt: isoDateTimeSchema,
  }),
  "PublicUser",
);

export const memberPresenceSchema = withId(
  z.object({
    gymId: objectIdSchema,
    gymName: z.string(),
    enteredAt: isoDateTimeSchema,
  }),
  "MemberPresence",
);

export const userDirectoryRowSchema = withId(
  publicUserSchema.extend({
    subscriptionStatus: z.enum(["active", "frozen", "expired", "none"]),
    subscriptionGymIds: z.array(objectIdSchema).meta({
      description:
        "Gyms of the member's currently active subscription periods; empty when there is none",
    }),
    subscriptionEndsAt: isoDateTimeSchema.nullable().meta({
      description:
        "End of the current period when active, of the latest past period when expired, null when none",
    }),
    presence: memberPresenceSchema.nullable().meta({
      description:
        "Gym the user is counted inside right now; null when outside or when that gym is outside the caller's scope",
    }),
  }),
  "UserDirectoryRow",
);

export const userDirectoryPageSchema = withId(
  z.object({
    total: z.number().int().min(0),
    page: z.number().int().min(1),
    pageSize: z.number().int().min(1),
    items: z.array(userDirectoryRowSchema),
  }),
  "UserDirectoryPage",
);

export const memberBanSchema = withId(
  z.object({ reason: z.string(), bannedAt: isoDateTimeSchema }),
  "MemberBan",
);

export const freezeConfigSchema = withId(
  z.object({
    enabled: z.boolean(),
    memberSelfService: z.boolean().meta({
      description: "Members may freeze/resume from the app themselves",
    }),
    maxPerYear: z.number().int().min(0).max(12),
    maxDays: z.number().int().min(1).max(180),
  }),
  "FreezeConfig",
);

export const myProfileSchema = withId(
  z.object({
    id: objectIdSchema,
    email: z.email(),
    name: z.string(),
    role: roleSchema,
    gymIds: z.array(objectIdSchema),
    mustChangePassword: z.boolean(),
    twoFactorEnabled: z.boolean(),
    profilePhotoUrl: z.url().nullable(),
    age: z.number().nullable().meta({
      description: "Age used to prefill the calorie calculator",
    }),
    heightCm: z.number().nullable().meta({
      description: "Height used to prefill the calorie calculator (cm)",
    }),
    weightKg: z.number().nullable().meta({
      description: "Weight used to prefill the calorie calculator (kg)",
    }),
    ban: memberBanSchema.nullable().meta({
      description: "Set while the member is banned",
    }),
  }),
  "MyProfile",
);

export const myBodyMetricsSchema = withId(
  z.object({
    age: z.number().nullable(),
    heightCm: z.number().nullable(),
    weightKg: z.number().nullable(),
  }),
  "MyBodyMetrics",
);

export const myBodyMetricsUpdateSchema = withId(
  z
    .object({
      age: z.number().int().min(18).max(80).nullable(),
      heightCm: z.number().min(120).max(230).nullable(),
      weightKg: z.number().min(35).max(300).nullable(),
    })
    .partial()
    .meta({
      description:
        "Omitted fields remain unchanged; fields sent as `null` are cleared. At least one field is required.",
    }),
  "MyBodyMetricsUpdate",
);

export const myWeightHistorySchema = withId(
  z.object({
    entries: z.array(
      z.object({
        weightKg: z.number(),
        at: z.iso.datetime(),
      }),
    ),
  }),
  "MyWeightHistory",
);

export const currencySchema = withId(
  z.enum(["TRY", "USD", "EUR", "GBP"]),
  "CurrencyCode",
);

const minorUnitsSchema = z.number().int().meta({
  description: "Integer amount in minor units (kuruş for TRY); never a float",
});

export const packageDurationSchema = withId(
  z.object({
    unit: z.enum(["month", "day"]),
    value: z.number().int().min(1).max(366).meta({
      description: "Months 1-24 (clamped calendar months) or days 1-366",
    }),
  }),
  "PackageDuration",
);

export const subscriptionSaleSchema = withId(
  z.object({
    packageId: objectIdSchema.nullable().meta({
      description: "Null for a custom grant",
    }),
    packageName: z.string(),
    duration: packageDurationSchema,
    listPriceMinor: minorUnitsSchema.nullable(),
    priceMinor: minorUnitsSchema.meta({
      description: "What the member owes",
    }),
    currency: currencySchema,
    nextPaymentDue: isoDateTimeSchema.nullable(),
  }),
  "SubscriptionSale",
);

export const subscriptionSchema = withId(
  z.object({
    id: objectIdSchema,
    userId: objectIdSchema,
    startsAt: isoDateTimeSchema,
    endsAt: isoDateTimeSchema,
    note: z.string().optional(),
    gymIds: z.array(objectIdSchema),
    createdBy: z.string(),
    createdAt: isoDateTimeSchema,
    sale: subscriptionSaleSchema.nullable().meta({
      description:
        "Null for periods created before pricing existed and, for a non-owner, for periods with no gym in their scope",
    }),
    paidMinor: minorUnitsSchema.nullable(),
    balanceMinor: minorUnitsSchema.nullable(),
  }),
  "Subscription",
);

export const packageSchema = withId(
  z.object({
    id: objectIdSchema,
    name: z.string(),
    duration: packageDurationSchema,
    priceMinor: minorUnitsSchema.nullable().meta({
      description: "Null until the owner has set a price",
    }),
    active: z.boolean(),
    legacyMonths: z
      .union([z.literal(1), z.literal(3), z.literal(6), z.literal(12)])
      .nullable(),
    createdAt: isoDateTimeSchema,
    updatedAt: isoDateTimeSchema,
  }),
  "Package",
);

export const packageListResponseSchema = withId(
  z.object({ packages: z.array(packageSchema), currency: currencySchema }),
  "PackageListResponse",
);

export const createPackageRequestSchema = withId(
  z
    .object({
      name: z.string().trim().min(1).max(80),
      duration: packageDurationSchema,
      priceMinor: minorUnitsSchema.min(0).max(100_000_000_00).nullable(),
    })
    .strict(),
  "CreatePackageRequest",
);

export const updatePackageRequestSchema = withId(
  z
    .object({
      name: z.string().trim().min(1).max(80).optional(),
      duration: packageDurationSchema.optional(),
      priceMinor: minorUnitsSchema
        .min(0)
        .max(100_000_000_00)
        .nullable()
        .optional(),
      active: z.boolean().optional(),
    })
    .strict(),
  "UpdatePackageRequest",
);

export const paymentMethodSchema = withId(
  z.enum(["cash", "card", "transfer", "other"]),
  "PaymentMethod",
);

export const paymentSchema = withId(
  z.object({
    id: objectIdSchema,
    subscriptionId: objectIdSchema,
    userId: objectIdSchema.nullable().meta({
      description: "Null after the member's account was deleted",
    }),
    gymId: objectIdSchema,
    amountMinor: minorUnitsSchema,
    currency: currencySchema,
    method: paymentMethodSchema,
    paidAt: isoDateTimeSchema,
    note: z.string().nullable(),
    recordedBy: z.string(),
    recordedByName: z.string().nullable(),
    packageName: z.string(),
    void: z
      .object({
        at: isoDateTimeSchema,
        by: z.string(),
        reason: z.string().nullable(),
      })
      .nullable(),
  }),
  "Payment",
);

export const recordPaymentRequestSchema = withId(
  z
    .object({
      amountMinor: minorUnitsSchema.min(1),
      method: paymentMethodSchema,
      gymId: objectIdSchema.meta({
        description: "In the caller's scope and on the period's gymIds",
      }),
      note: z.string().trim().max(200).optional(),
      requestId: z.string().uuid().meta({
        description: "Client UUID; a repeat returns the existing payment",
      }),
    })
    .strict(),
  "RecordPaymentRequest",
);

export const voidPaymentRequestSchema = withId(
  z.object({ reason: z.string().trim().min(3).max(200) }).strict(),
  "VoidPaymentRequest",
);

export const paymentResultSchema = withId(
  z.object({
    payment: paymentSchema,
    paidMinor: minorUnitsSchema,
    balanceMinor: minorUnitsSchema,
  }),
  "PaymentResult",
);

export const updateSubscriptionSaleRequestSchema = withId(
  z.object({ nextPaymentDue: isoDateTimeSchema.nullable() }).strict(),
  "UpdateSubscriptionSaleRequest",
);

const cashPaymentSchema = paymentSchema.extend({
  memberName: z.string().nullable(),
});

export const cashReportSchema = withId(
  z.object({
    day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    timeZone: z.string(),
    totals: z.array(
      z.object({
        currency: currencySchema,
        totalMinor: minorUnitsSchema,
        count: z.number().int(),
        byMethod: z.array(
          z.object({
            method: paymentMethodSchema,
            totalMinor: minorUnitsSchema,
            count: z.number().int(),
          }),
        ),
        byStaff: z.array(
          z.object({
            userId: z.string(),
            name: z.string().nullable(),
            totalMinor: minorUnitsSchema,
            count: z.number().int(),
          }),
        ),
      }),
    ),
    payments: z.array(cashPaymentSchema),
    voided: z.array(cashPaymentSchema),
    truncated: z.boolean(),
  }),
  "CashReport",
);

export const debtorRowSchema = withId(
  z.object({
    subscriptionId: objectIdSchema,
    userId: objectIdSchema,
    firstName: z.string(),
    lastName: z.string(),
    email: z.string(),
    phone: z.string(),
    packageName: z.string(),
    startsAt: isoDateTimeSchema,
    endsAt: isoDateTimeSchema,
    priceMinor: minorUnitsSchema,
    paidMinor: minorUnitsSchema,
    balanceMinor: minorUnitsSchema,
    currency: currencySchema,
    nextPaymentDue: isoDateTimeSchema.nullable(),
    overdue: z.boolean(),
  }),
  "DebtorRow",
);

export const inactiveMemberRowSchema = withId(
  z.object({
    userId: objectIdSchema,
    name: z.string(),
    email: z.string(),
    phone: z.string(),
    lastEntryAt: isoDateTimeSchema.nullable(),
    daysSinceLastEntry: z.number().int().nonnegative().nullable(),
    periodEndsAt: isoDateTimeSchema,
  }),
  "InactiveMemberRow",
);

export const lapsedMemberRowSchema = withId(
  z.object({
    userId: objectIdSchema,
    name: z.string(),
    email: z.string(),
    phone: z.string(),
    endedAt: isoDateTimeSchema,
    lastEntryAt: isoDateTimeSchema.nullable(),
  }),
  "LapsedMemberRow",
);

export const sharingConfigSchema = withId(
  z.object({
    memberMaxSessions: z.number().int().min(1).max(10),
    staffMaxSessions: z.number().int().min(1).max(20),
    signalThreshold: z.number().int().min(1).max(20),
    signalWindowHours: z.number().int().min(1).max(168),
    qrBlockHours: z.number().int().min(1).max(168),
  }),
  "SharingConfig",
);

// Legal text is not embedded in the product; the operator enters URLs for
// documents published under applicable law (see docs/legal/README.md).
export const legalConfigSchema = withId(
  z.object({
    dataProcessingUrl: legalDocumentUrlSchema.nullable(),
    privacyUrl: legalDocumentUrlSchema.nullable(),
    version: z.number().int().min(1),
  }),
  "LegalConfig",
);

export const locationSchema = withId(
  z.object({
    lat: z.number().finite(),
    lng: z.number().finite(),
    radiusM: z
      .number()
      .int()
      .min(GEOFENCE_RADIUS_M_MIN)
      .max(GEOFENCE_RADIUS_M_MAX),
  }),
  "GymLocation",
);

export const reminderConfigSchema = withId(
  z.object({
    enabled: z.boolean(),
    daysBefore: z.array(z.number().int().min(0).max(90)).min(1).max(5),
  }),
  "ReminderConfig",
);

export const gymSchema = withId(
  z.object({
    id: objectIdSchema,
    name: z.string(),
    location: locationSchema.nullable(),
    capacity: z.number().positive().nullable(),
    autoExitHours: z.number().int().min(1).max(48),
    sharing: sharingConfigSchema,
    reminders: reminderConfigSchema,
    active: z.boolean().meta({
      description:
        "Gyms are deactivated, never deleted; an inactive gym refuses every entry scan",
    }),
    createdAt: isoDateTimeSchema,
  }),
  "Gym",
);

export const gymRefSchema = withId(
  z.object({ id: objectIdSchema, name: z.string(), active: z.boolean() }),
  "GymRef",
);

export const chainSettingsSchema = withId(
  z.object({
    chainName: z.string(),
    legal: legalConfigSchema,
    freeze: freezeConfigSchema,
    currency: currencySchema,
  }),
  "ChainSettings",
);

export const adminStatsSchema = withId(
  z.object({
    activeMembers: z.number().int().nonnegative().meta({
      description: "Frozen members excluded",
    }),
    frozenMembers: z.number().int().nonnegative(),
    renewalsDue: z.number().int().nonnegative(),
  }),
  "AdminStats",
);

export const auditLogSchema = withId(
  z.object({
    id: objectIdSchema,
    actorId: z.string(),
    actorEmail: z.string().nullable(),
    action: z.string(),
    targetId: z.string().optional(),
    details: z.record(z.string(), z.unknown()).optional(),
    at: isoDateTimeSchema,
    gymId: objectIdSchema.nullable().meta({
      description: "Null for chain-level actions",
    }),
  }),
  "AuditLogEntry",
);

export const gateRejectCodeSchema = withId(
  z.enum([
    "INVALID_QR",
    "UNKNOWN_DEVICE",
    "DEVICE_OFFLINE",
    "NO_ACTIVE_SUBSCRIPTION",
    "NOT_ALLOWED_AT_GYM",
    "GYM_INACTIVE",
    "LOCATION_REQUIRED",
    "OUT_OF_RANGE",
    "MOCK_LOCATION",
    "SHARING_BLOCKED",
    "ALREADY_INSIDE",
    "ENTRY_COOLDOWN",
    "NOT_INSIDE",
    "GYM_LOCATION_UNSET",
    "RATE_LIMITED",
    "BANNED",
  ]),
  "GateRejectCode",
);

export const entryEventSchema = withId(
  z.object({
    id: objectIdSchema,
    gymId: objectIdSchema.nullable(),
    deviceId: z.string(),
    deviceName: z.string(),
    userId: z.string().nullable(),
    memberName: z.string().nullable(),
    allowed: z.boolean(),
    source: z.enum(["qr", "reception"]),
    actorName: z.string().nullable(),
    staffReason: z.string().nullable(),
    reason: gateRejectCodeSchema.nullable(),
    at: isoDateTimeSchema,
    distanceM: z.number().int().nonnegative().nullable().meta({
      description:
        "Metres between the scanning phone and the configured gym location, or null when either was unknown at scan time (including events recorded before this was tracked)",
    }),
  }),
  "EntryEvent",
);

export const deletionRequestSchema = withId(
  z.object({
    id: objectIdSchema,
    userId: objectIdSchema,
    email: z.string(),
    name: z.string(),
    requestedAt: isoDateTimeSchema,
    status: z.enum(["pending", "approved", "rejected"]),
    erasureStartedAt: isoDateTimeSchema.nullable(),
    resolvedAt: isoDateTimeSchema.nullable(),
    resolvedBy: z.string().nullable(),
    requestedBy: z
      .object({ id: z.string(), name: z.string() })
      .nullable()
      .meta({ description: "Staff member who opened it; null for the member" }),
    reason: z.string().nullable(),
  }),
  "DeletionRequest",
);

export const deviceDirectionSchema = withId(
  z.enum(["in", "out"]),
  "DeviceDirection",
);

export const deviceModeSchema = withId(
  z.enum(["in", "out", "both"]),
  "DeviceMode",
);

export const deviceSchema = withId(
  z.object({
    id: objectIdSchema,
    gymId: objectIdSchema,
    name: z.string(),
    direction: deviceModeSchema,
    online: z.boolean(),
    lastSeenAt: isoDateTimeSchema.nullable(),
    createdAt: isoDateTimeSchema,
    uptime24h: z.number().min(0).max(100),
    qrContent: z.string().meta({
      description: 'Static QR; entry-face QR when direction is "both"',
    }),
    exitQrContent: z.string().nullable().meta({
      description: 'Exit-face QR when direction is "both"; otherwise null',
    }),
  }),
  "Device",
);

export const deviceCreatedSchema = withId(
  z.object({
    id: objectIdSchema,
    gymId: objectIdSchema,
    name: z.string(),
    direction: deviceModeSchema,
    token: z.string(),
    qrContent: z.string().meta({
      description: 'Static QR; entry-face QR when direction is "both"',
    }),
    exitQrContent: z.string().nullable().meta({
      description: 'Exit-face QR when direction is "both"; otherwise null',
    }),
  }),
  "DeviceCreated",
);

export const profilePhotoResponseSchema = withId(
  z.object({ profilePhotoUrl: z.url().nullable() }),
  "ProfilePhotoResponse",
);

export const myFreezeAllowanceSchema = withId(
  z.object({
    canFreeze: z.boolean(),
    usedInLastYear: z.number().int().nonnegative(),
    maxPerYear: z.number().int(),
    maxDays: z.number().int(),
  }),
  "MyFreezeAllowance",
);

export const mySubscriptionGymSchema = withId(
  z.object({
    id: objectIdSchema,
    name: z.string(),
    active: z.boolean(),
    startsAt: isoDateTimeSchema,
    endsAt: isoDateTimeSchema,
    remainingDays: z.number().int().nonnegative(),
  }),
  "MySubscriptionGym",
);

export const mySubscriptionSchema = withId(
  z.object({
    active: z.boolean(),
    startsAt: isoDateTimeSchema.nullable(),
    endsAt: isoDateTimeSchema.nullable(),
    remainingDays: z.number().int().nonnegative(),
    gymIds: z.array(objectIdSchema),
    gyms: z.array(mySubscriptionGymSchema),
    freeze: z.object({ startedAt: isoDateTimeSchema }).nullable().meta({
      description: "Set while frozen; the next entry scan resumes it",
    }),
    freezeAllowance: myFreezeAllowanceSchema,
    billing: z
      .object({
        packageName: z.string().nullable(),
        balanceMinor: minorUnitsSchema,
        currency: currencySchema,
        nextPaymentDue: isoDateTimeSchema.nullable(),
      })
      .nullable()
      .meta({
        description:
          "Package and outstanding balance; null when nothing was ever priced",
      }),
  }),
  "MySubscription",
);

export const myEntriesSchema = withId(
  z.object({
    days: z.array(
      z.object({
        date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .meta({
            description: "Calendar day in the gym time zone",
          }),
        entries: z.number().int().positive(),
      }),
    ),
    timeZone: z.string().meta({
      description: "IANA time zone used to calculate days",
    }),
  }),
  "MyEntries",
);

export const gateScanResponseSchema = withId(
  z.object({
    ok: z.literal(true),
    deviceName: z.string(),
    direction: deviceDirectionSchema,
    openMs: z.number().int().positive(),
    unfrozen: z.boolean().optional().meta({
      description: "True when this entry scan ended the member's freeze",
    }),
  }),
  "GateScanResponse",
);

export const occupancySchema = withId(
  z.object({
    gymId: objectIdSchema,
    gymName: z.string(),
    inside: z.number().int().nonnegative(),
    capacity: z.number().positive().nullable(),
    ratio: z.number().nonnegative().nullable(),
  }),
  "Occupancy",
);

export const gymInsideSchema = withId(
  z.object({
    gymId: objectIdSchema,
    members: z.array(
      z.object({
        userId: objectIdSchema,
        name: z.string(),
        profilePhotoUrl: z.string().nullable(),
        enteredAt: isoDateTimeSchema,
      }),
    ),
  }),
  "GymInside",
);

export const myOccupancySchema = withId(
  z.object({ gyms: z.array(occupancySchema) }),
  "MyOccupancy",
);

export const myDeletionRequestSchema = withId(
  z.object({
    status: z.enum(["none", "pending", "rejected"]),
    requestedAt: isoDateTimeSchema.nullable(),
  }),
  "MyDeletionRequest",
);

export const healthSchema = withId(
  z.object({
    status: z.literal("ok"),
    service: z.string(),
    timestamp: isoDateTimeSchema,
  }),
  "Health",
);

export const authUserSchema = withId(
  z.object({
    id: z.string(),
    email: z.email(),
    name: z.string(),
    emailVerified: z.boolean(),
    image: z.url().nullable().optional(),
    createdAt: isoDateTimeSchema,
    updatedAt: isoDateTimeSchema,
    firstName: z.string(),
    lastName: z.string(),
    phone: z.string(),
    role: roleSchema,
    mustChangePassword: z.boolean(),
    twoFactorEnabled: z.boolean().optional(),
    dataProcessingAccepted: z.boolean(),
    privacyAccepted: z.boolean(),
    dataProcessingAcceptedAt: isoDateTimeSchema.nullable().optional(),
    privacyAcceptedAt: isoDateTimeSchema.nullable().optional(),
  }),
  "AuthUser",
);

export const authSessionSchema = withId(
  z.object({
    id: z.string(),
    userId: z.string(),
    token: z.string(),
    expiresAt: isoDateTimeSchema,
    createdAt: isoDateTimeSchema,
    updatedAt: isoDateTimeSchema,
    ipAddress: z.string().nullable().optional(),
    userAgent: z.string().nullable().optional(),
    deviceFingerprint: z.string().optional(),
  }),
  "AuthSession",
);

export const authErrorSchema = withId(
  z.object({
    code: z.string().optional(),
    message: z.string(),
  }),
  "AuthError",
);

// Request schemas mirror the file-specific Zod validators in routes/*.ts.
export const initialPasswordRequestSchema = withId(
  z.object({
    currentPassword: z.string(),
    newPassword: z.string().min(8),
  }),
  "InitialPasswordRequest",
);

export const roleRequestSchema = withId(
  z.object({
    role: roleSchema,
    mfaCode: z.string().min(1).optional(),
    mfaMethod: z.enum(["totp", "otp"]).optional(),
  }),
  "RoleRequest",
);

export const setSubscriptionGymsRequestSchema = withId(
  z
    .object({
      gymIds: z.array(z.string()).min(1).meta({
        description:
          "Replaces the period's gyms; dates stay. Non-owners may only add or remove gyms in their scope",
      }),
    })
    .strict(),
  "SetSubscriptionGymsRequest",
);

const saleRequestBase = {
  userId: z.string(),
  expectedCurrency: currencySchema,
  expectedDuration: packageDurationSchema,
  gymIds: z.array(z.string()).min(1).meta({
    description: "Active gyms the member may enter during this period",
  }),
  nextPaymentDue: isoDateTimeSchema.nullable().optional(),
  note: z.string().trim().max(500).optional(),
  requestId: z.string().uuid().meta({
    description:
      "Client UUID; a repeat returns the existing period instead of a second one",
  }),
};

export const createSubscriptionRequestSchema = withId(
  z.union([
    z
      .object({
        ...saleRequestBase,
        packageId: objectIdSchema,
        priceMinor: minorUnitsSchema.min(0).optional().meta({
          description: "Price override; owner/admin only",
        }),
        expectedPriceMinor: minorUnitsSchema
          .min(0)
          .max(10_000_000_000)
          .optional()
          .meta({
            description:
              "Without an override, a changed catalog price returns 409 PACKAGE_PRICE_CHANGED",
          }),
      })
      .strict(),
    z
      .object({
        ...saleRequestBase,
        custom: z
          .object({
            days: z.number().int().min(1).max(366),
            priceMinor: minorUnitsSchema.min(0),
            label: z.string().trim().min(1).max(80).optional(),
          })
          .strict(),
      })
      .strict()
      .meta({ description: "Custom grant; owner/admin only" }),
  ]),
  "CreateSubscriptionRequest",
);

const numericFormValue = z.union([z.number(), z.string()]).meta({
  description:
    "A number, or a numeric form string accepted by z.coerce.number()",
});

export const chainSettingsRequestSchema = withId(
  z.object({
    chainName: z.string().trim().min(1),
    legal: legalConfigSchema.optional(),
    freeze: freezeConfigSchema.optional(),
    currency: currencySchema.optional(),
  }),
  "ChainSettingsRequest",
);

export const createGymRequestSchema = withId(
  z.object({
    name: z.string().trim().min(1).max(100),
    location: locationSchema.nullish(),
    capacity: numericFormValue.nullish(),
    autoExitHours: numericFormValue.nullish(),
  }),
  "GymCreateInput",
);

export const updateGymRequestSchema = withId(
  z.object({
    name: z.string().trim().min(1).max(100).optional(),
    active: z.boolean().optional(),
  }),
  "GymUpdateInput",
);

export const gymSettingsRequestSchema = withId(
  z.object({
    location: z
      .object({
        lat: numericFormValue,
        lng: numericFormValue,
        radiusM: numericFormValue.optional().meta({
          description: `Whole metres, ${GEOFENCE_RADIUS_M_MIN}–${GEOFENCE_RADIUS_M_MAX}; defaults to ${GEOFENCE_RADIUS_M_DEFAULT} when omitted`,
        }),
      })
      .nullish(),
    capacity: numericFormValue.nullish(),
    autoExitHours: numericFormValue.nullish(),
    sharing: sharingConfigSchema.optional(),
    reminders: reminderConfigSchema.optional(),
  }),
  "GymSettings",
);

export const setUserGymsRequestSchema = withId(
  z.object({ gymIds: z.array(z.string()) }),
  "SetUserGymsRequest",
);

export const createDeviceRequestSchema = withId(
  z.object({
    name: z.string().trim().min(1).max(100),
    direction: deviceModeSchema.default("in"),
  }),
  "CreateDeviceRequest",
);

export const gateScanRequestSchema = withId(
  z.object({
    qr: z.string().min(1).max(200),
    lat: z.number().optional(),
    lng: z.number().optional(),
    mocked: z.boolean().optional(),
  }),
  "GateScanRequest",
);

export const signUpRequestSchema = withId(
  z.object({
    name: z.string(),
    email: z.email(),
    password: z.string().min(8),
    firstName: z.string(),
    lastName: z.string(),
    phone: z.string(),
    dataProcessingAccepted: z.literal(true),
    privacyAccepted: z.literal(true),
    callbackURL: z.string().optional(),
    rememberMe: z.boolean().optional(),
  }),
  "SignUpRequest",
);

export const signInRequestSchema = withId(
  z.object({
    email: z.email(),
    password: z.string(),
    callbackURL: z.string().optional(),
    rememberMe: z.boolean().default(true).optional(),
  }),
  "SignInRequest",
);

export const sendOtpRequestSchema = withId(
  z.object({
    email: z.email(),
    type: z.enum([
      "email-verification",
      "sign-in",
      "forget-password",
      "change-email",
    ]),
  }),
  "SendOtpRequest",
);

export const verifyEmailOtpRequestSchema = withId(
  z.object({
    email: z.email(),
    otp: z.string().length(6),
  }),
  "VerifyEmailOtpRequest",
);

export const signUpResponseSchema = withId(
  z.object({
    token: z.string().nullable().optional(),
    user: authUserSchema,
  }),
  "SignUpResponse",
);

export const signInResponseSchema = withId(
  z.object({
    redirect: z.boolean(),
    token: z.string(),
    url: z.string().nullable().optional(),
    user: authUserSchema,
  }),
  "SignInResponse",
);

export const otpSuccessSchema = withId(
  z.object({ success: z.literal(true) }),
  "OtpSuccess",
);

export const verifyEmailOtpResponseSchema = withId(
  z.object({
    status: z.literal(true),
    token: z.string().nullable(),
    user: authUserSchema,
  }),
  "VerifyEmailOtpResponse",
);

export const getSessionResponseSchema = withId(
  z
    .object({
      session: authSessionSchema,
      user: authUserSchema,
    })
    .nullable(),
  "GetSessionResponse",
);

export const createSubscriptionResponseSchema = withId(
  z.object({
    ok: z.literal(true),
    id: objectIdSchema,
    startsAt: isoDateTimeSchema,
    endsAt: isoDateTimeSchema,
  }),
  "CreateSubscriptionResponse",
);

export const cancelSubscriptionResponseSchema = withId(
  z.object({
    ok: z.literal(true),
    shifted: z.array(subscriptionSchema),
  }),
  "CancelSubscriptionResponse",
);

export const banMemberRequestSchema = withId(
  z.object({ reason: z.string().trim().min(3).max(500) }),
  "BanMemberRequest",
);

export const createMemberDeletionRequestSchema = withId(
  z.object({ reason: z.string().trim().max(500).optional() }),
  "CreateMemberDeletionRequest",
);

export const memberFreezeStateSchema = withId(
  z.object({
    active: z
      .object({
        startedAt: isoDateTimeSchema,
        maxDays: z.number().int(),
        startedBy: z.string(),
      })
      .nullable(),
    usedInLastYear: z.number().int().nonnegative(),
    config: freezeConfigSchema,
  }),
  "MemberFreezeState",
);

export const memberDetailSchema = withId(
  z.object({
    user: userDirectoryRowSchema,
    ban: memberBanSchema.extend({ bannedBy: z.string() }).nullable(),
    freeze: memberFreezeStateSchema,
    pendingDeletion: z
      .object({
        id: objectIdSchema,
        requestedAt: isoDateTimeSchema,
        requestedBy: z.object({ id: z.string(), name: z.string() }).nullable(),
      })
      .nullable(),
  }),
  "MemberDetail",
);

export const myPresenceSchema = withId(
  z.object({
    inside: z
      .object({
        gymId: objectIdSchema,
        gymName: z.string(),
        enteredAt: isoDateTimeSchema,
      })
      .nullable(),
    lastEntry: z
      .object({
        gymId: objectIdSchema,
        gymName: z.string(),
        at: isoDateTimeSchema,
      })
      .nullable(),
  }),
  "MyPresence",
);

export const myBusyHoursSchema = withId(
  z.object({
    gymId: objectIdSchema,
    timeZone: z.string(),
    weekday: z.number().int().min(0).max(6),
    sampleDays: z.number().int().min(0).max(4),
    hours: z.array(
      z.object({
        hour: z.number().int().min(0).max(23),
        avgEntries: z.number().nonnegative(),
      }),
    ),
  }),
  "MyBusyHours",
);

export const gateDeviceSummarySchema = withId(
  z.object({
    id: objectIdSchema,
    name: z.string(),
    direction: z.enum(["in", "out", "both"]),
    online: z.boolean(),
  }),
  "GateDeviceSummary",
);

export const gateOpenRequestSchema = withId(
  z.object({
    userId: objectIdSchema,
    deviceId: objectIdSchema,
    direction: z.enum(["in", "out"]),
    reason: z.string().trim().min(3).max(200),
  }),
  "GateOpenRequest",
);
