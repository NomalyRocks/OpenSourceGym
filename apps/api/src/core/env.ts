import { z } from "zod";

const LOOPBACK_HOST = "127.0.0.1";
const LOCAL_AUTH_SECRET = "dev-only-secret-do-not-use-in-prod";

/** Cleans a comma-separated origin list and converts it to an array. */
const originList = z
  .string()
  .transform((value) =>
    value
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean),
  )
  .pipe(z.array(z.url()).nonempty());

const port = z.coerce.number().int().min(1).max(65535);

// A report "day" is the gym's local day, not the UTC day: if a 01:00 entry
// lands in yesterday's bucket, daily counts will not match what the gym owner
// sees. Intl throws RangeError for an invalid zone name; catch that at startup
// and return a clear error.
const timeZone = z.string().refine(
  (value) => {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: value });
      return true;
    } catch {
      return false;
    }
  },
  { message: "must be a valid IANA time zone (for example Europe/Istanbul)" },
);

const envSchema = z.object({
  PORT: port.default(3000),
  HOST: z.string().trim().min(1).optional(),
  DEV_ALLOW_LAN: z.enum(["true", "false"]).default("false"),
  // A closed set, not a free string: every production-only guard in the
  // codebase keys off an exact "production" match, so a typo such as
  // NODE_ENV=prod would silently boot a production install with development
  // behaviour (weak BETTER_AUTH_SECRET, the fixed bootstrap admin password).
  // Rejecting the unknown value at startup is the only safe reading.
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  MONGODB_URI: z.string().min(1).default("mongodb://localhost:27017/opengym"),
  REDIS_URL: z.string().min(1).default("redis://localhost:6379"),
  BETTER_AUTH_SECRET: z.string().min(1).optional(),
  // Only consumed on the very first boot, while no administrator exists.
  // Production requires it then (resolveInitialAdminPassword); afterwards the
  // variable is dead weight and should be removed from the environment.
  INITIAL_ADMIN_PASSWORD: z.string().min(1).optional(),
  BETTER_AUTH_URL: z.url().default("http://localhost:3000"),
  // Number of reverse-proxy hops in front of the API (Express "trust proxy").
  // 0 trusts none: req.ip is the socket address. Behind Caddy in production it
  // must be 1, otherwise every client shares Caddy's address and each per-IP
  // rate limit collapses into one global bucket.
  TRUST_PROXY: z.coerce.number().int().min(0).max(10).default(0),
  // prefault (not default): the fallback must also pass through transformation
  // and validation; otherwise Zod short-circuits on output and leaves a raw string.
  TRUSTED_ORIGINS: originList.prefault("http://localhost:5173"),
  R2_ACCOUNT_ID: z.string().optional(),
  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),
  R2_BUCKET_NAME: z.string().optional(),
  R2_PUBLIC_BASE_URL: z.url().optional(),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: port.default(587),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  SMTP_FROM: z.string().default("OpenGym <noreply@opengym.local>"),
  SMTP_ALLOW_INSECURE: z.enum(["true", "false"]).default("false"),
  // prefault: the fallback must also pass through refine (see TRUSTED_ORIGINS).
  REPORTS_TIME_ZONE: timeZone.prefault("Europe/Istanbul"),
});

// An empty string means "undefined." Docker Compose syntax `${VAR:-}` passes
// the variable WITH AN EMPTY VALUE rather than omitting it; without filtering
// this out, an empty optional URL such as R2_PUBLIC_BASE_URL fails validation
// and every installation without R2 enters a startup crash loop.
const presentEnv = Object.fromEntries(
  Object.entries(process.env).filter(([, value]) => value !== ""),
);

const parsed = envSchema
  .superRefine((value, context) => {
    const production = value.NODE_ENV === "production";
    const allowDevLan = value.DEV_ALLOW_LAN === "true";
    if (allowDevLan && value.NODE_ENV !== "development") {
      context.addIssue({
        code: "custom",
        path: ["DEV_ALLOW_LAN"],
        message: "can only be enabled in development",
      });
    }
    if (
      !production &&
      !allowDevLan &&
      value.HOST &&
      ![LOOPBACK_HOST, "::1", "localhost"].includes(value.HOST)
    ) {
      context.addIssue({
        code: "custom",
        path: ["HOST"],
        message: "non-loopback development binds require DEV_ALLOW_LAN=true",
      });
    }
    // The built-in development signing key must never be used on the network.
    const secret = value.BETTER_AUTH_SECRET;
    if (
      (production || allowDevLan) &&
      (!secret || secret.length < 32 || secret === LOCAL_AUTH_SECRET)
    ) {
      context.addIssue({
        code: "custom",
        path: ["BETTER_AUTH_SECRET"],
        message:
          "set a non-default secret of at least 32 characters for production or development LAN mode",
      });
    }
  })
  .safeParse(presentEnv);

if (!parsed.success) {
  // Configuration errors must not be deferred until runtime: print every
  // rejected variable and its reason at once, then terminate the process.
  const issues = parsed.error.issues
    .map((issue) => `  ${issue.path.join(".") || "(root)"}: ${issue.message}`)
    .join("\n");
  console.error(`Invalid environment configuration:\n${issues}`);
  process.exit(1);
}

const raw = parsed.data;
const allowDevLan = raw.DEV_ALLOW_LAN === "true";
// Do not resolve an arbitrary hostname when binding in loopback-only mode.
const developmentHost = raw.HOST === "localhost" ? LOOPBACK_HOST : raw.HOST;

export const env = {
  port: raw.PORT,
  host:
    raw.NODE_ENV === "production"
      ? raw.HOST
      : (developmentHost ?? (allowDevLan ? "0.0.0.0" : LOOPBACK_HOST)),
  allowDevLan,
  nodeEnv: raw.NODE_ENV,
  mongodbUri: raw.MONGODB_URI,
  redisUrl: raw.REDIS_URL,
  betterAuthSecret: raw.BETTER_AUTH_SECRET ?? LOCAL_AUTH_SECRET,
  initialAdminPassword: raw.INITIAL_ADMIN_PASSWORD,
  betterAuthUrl: raw.BETTER_AUTH_URL,
  trustProxy: raw.TRUST_PROXY,
  trustedOrigins: raw.TRUSTED_ORIGINS,
  reportsTimeZone: raw.REPORTS_TIME_ZONE,
  r2: {
    accountId: raw.R2_ACCOUNT_ID,
    accessKeyId: raw.R2_ACCESS_KEY_ID,
    secretAccessKey: raw.R2_SECRET_ACCESS_KEY,
    bucketName: raw.R2_BUCKET_NAME,
    publicBaseUrl: raw.R2_PUBLIC_BASE_URL,
  },
  smtp: {
    host: raw.SMTP_HOST,
    port: raw.SMTP_PORT,
    user: raw.SMTP_USER,
    pass: raw.SMTP_PASS,
    from: raw.SMTP_FROM,
    allowInsecure: raw.SMTP_ALLOW_INSECURE === "true",
  },
};
