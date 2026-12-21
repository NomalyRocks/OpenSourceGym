import type { DeviceDirection, GateRejectCode } from "@opengym/shared";
import { ObjectId } from "mongodb";
import {
  db,
  isDuplicateKeyError,
  toObjectId,
  userCollection,
} from "../../core/db.js";
import {
  AccountUnavailableError,
  erasedUsersKey,
  withAccountEventWrite,
} from "../../core/accountLifecycle.js";
import { redis } from "../../core/redis.js";

const QUEUE_KEY = "og:entry-events";
const PROCESSING_KEY = "og:entry-events:processing";
const DEAD_LETTER_KEY = "og:entry-events:dead";
const SCRUB_BATCH_SIZE = 128;

const REDACT_EVENT = `
local function redact(raw, erased)
  local ok, event = pcall(cjson.decode, raw)
  if ok and type(event) == 'table' and type(event.userId) == 'string'
      and redis.call('sismember', erased, event.userId) == 1 then
    event.userId = cjson.null
    event.memberName = cjson.null
    event.distanceM = cjson.null
    event.autoExitedGymId = nil
    event.staffReason = cjson.null
    return cjson.encode(event)
  end
  return raw
end
`;

const PUSH_EVENT =
  REDACT_EVENT +
  `
return redis.call('lpush', KEYS[1], redact(ARGV[1], KEYS[2]))
`;

const SCRUB_BATCH =
  REDACT_EVENT +
  `
local size = redis.call('llen', KEYS[1])
local start = math.max(0, size - tonumber(ARGV[1]))
local last = math.min(size - 1, start + tonumber(ARGV[2]) - 1)
for i, raw in ipairs(redis.call('lrange', KEYS[1], start, last)) do
  local redacted = redact(raw, KEYS[2])
  if redacted ~= raw then redis.call('lset', KEYS[1], start + i - 1, redacted) end
end
return size - last - 1
`;

const READ_PROCESSING =
  REDACT_EVENT +
  `
local raw = redis.call('lindex', KEYS[1], -1)
if not raw then return nil end
local updated = redact(raw, KEYS[2])
local ok, event = pcall(cjson.decode, updated)
if ok and type(event) == 'table' and type(event.at) == 'string' then
  if type(event.eventId) ~= 'string' or #event.eventId ~= 24
      or not string.match(event.eventId, '^%x+$') then
    event.eventId = ARGV[1]
    updated = cjson.encode(event)
  end
end
if updated ~= raw then redis.call('lset', KEYS[1], -1, updated) end
return updated
`;

const FINISH_PROCESSING =
  REDACT_EVENT +
  `
local raw = redis.call('lindex', KEYS[1], -1)
if not raw then return 0 end
if ARGV[1] ~= '' then
  local ok, event = pcall(cjson.decode, raw)
  if not ok or type(event) ~= 'table' or event.eventId ~= ARGV[1] then return 0 end
elseif raw ~= ARGV[2] then
  return 0
end
if ARGV[4] == '1' then
  redis.call('lpush', KEYS[2], redact(ARGV[3], KEYS[3]))
end
redis.call('rpop', KEYS[1])
return 1
`;

const DRAIN_LEGACY_SCRUB =
  REDACT_EVENT +
  `
local batch = redis.call('lpop', KEYS[2], tonumber(ARGV[1]))
if batch then
  for _, raw in ipairs(batch) do
    redis.call('rpush', KEYS[1], redact(raw, KEYS[3]))
  end
end
return redis.call('exists', KEYS[2])
`;

export async function scrubQueuedEntryEvents(userId: string): Promise<void> {
  await redis.sAdd(erasedUsersKey, userId);
  // Scan from newest to oldest without moving records. A head push is already
  // redacted, and a tail pop can only make the next batch revisit scanned rows.
  // Scan in transfer order so an event moving between lists is still covered.
  for (const key of [QUEUE_KEY, PROCESSING_KEY, DEAD_LETTER_KEY]) {
    const keys = [key, erasedUsersKey];
    let remaining = await redis.lLen(key);
    while (remaining > 0) {
      remaining = Number(
        await redis.eval(SCRUB_BATCH, {
          keys,
          arguments: [String(remaining), String(SCRUB_BATCH_SIZE)],
        }),
      );
    }
  }
}

async function recoverQueues(): Promise<void> {
  // Previous versions could leave a scrub split across two keys at shutdown.
  for (const key of [QUEUE_KEY, DEAD_LETTER_KEY]) {
    const keys = [key, `${key}:scrubbing`, erasedUsersKey];
    const args = [String(SCRUB_BATCH_SIZE)];
    while (await redis.eval(DRAIN_LEGACY_SCRUB, { keys, arguments: args })) {
      // Keep Redis responsive between batches.
    }
  }
  // Recover once before consuming, in FIFO order within each list. The
  // in-flight event is first, then dead letters, then the untouched queue.
  for (const key of [DEAD_LETTER_KEY, PROCESSING_KEY]) {
    while ((await redis.lMove(key, QUEUE_KEY, "LEFT", "RIGHT")) !== null) {
      // Each move is atomic even if this startup is interrupted.
    }
  }
}

function finishProcessing(
  raw: string,
  eventId: string | undefined,
  deadLetter?: string,
): Promise<unknown> {
  return redis.eval(FINISH_PROCESSING, {
    keys: [PROCESSING_KEY, DEAD_LETTER_KEY, erasedUsersKey],
    arguments: [
      eventId ?? "",
      raw,
      deadLetter ?? "",
      deadLetter === undefined ? "0" : "1",
    ],
  });
}

function pushEvent(key: string, event: QueuedEvent): Promise<unknown> {
  return redis.eval(PUSH_EVENT, {
    keys: [key, erasedUsersKey],
    arguments: [JSON.stringify(event)],
  });
}

export interface EntryEventInput {
  /** Gym the scanned device belongs to; null when the scan never resolved a device */
  gymId: string | null;
  /**
   * Gym whose inside record this entry closed (a member is inside at most one
   * gym); null when none was closed.
   */
  autoExitedGymId?: string | null;
  deviceId: string;
  deviceName: string;
  userId: string | null;
  memberName: string | null;
  allowed: boolean;
  reason: GateRejectCode | null;
  at: Date;
  /**
   * Scan direction from the device record at event time. Persisted so deleting
   * the device later does not corrupt the historical scan's entry/exit
   * classification, even though `/api/me/entries` can no longer look it up.
   */
  direction: DeviceDirection;
  /**
   * Metres from the configured gym location, or null when either the phone sent
   * no coordinates or the operator has configured no location. Recorded so a
   * disputed scan can be reviewed after the fact.
   */
  distanceM: number | null;
}

// Pushes a turnstile event to the Redis queue (fire-and-forget)—does not delay the API response
export function enqueueEntryEvent(ev: EntryEventInput): void {
  void pushEvent(QUEUE_KEY, {
    ...ev,
    eventId: new ObjectId().toHexString(),
    at: ev.at.toISOString(),
  }).catch(console.error);
}

type QueuedEvent = Omit<EntryEventInput, "at"> & {
  at: string;
  eventId?: string;
};

const anonymousMember = {
  userId: null,
  memberName: null,
  distanceM: null,
  autoExitedGymId: null,
  staffReason: null,
};

const RETRY_DELAY_MS = 1000;
/** An event moves to the dead-letter list after this many attempts. */
const MAX_WRITE_ATTEMPTS = 5;

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface EntryEventConsumer {
  /** Stops the loop and closes the consumer's Redis connection. */
  stop(): Promise<void>;
  /** For readiness: whether the loop is running and Redis is connected. */
  isHealthy(): boolean;
}

// A deployment runs one API process consuming this queue.
export async function startEntryEventConsumer(): Promise<EntryEventConsumer> {
  // These two flags must be defined BEFORE the 'error' listener: if Redis errors
  // during connect(), the listener fires immediately, and flags in the TDZ would
  // make the handler throw ReferenceError and crash the process—the exact event
  // the listener is intended to prevent.
  let stopping = false;
  let running = true;

  const consumer = redis.duplicate();
  // duplicate() does not copy listeners. An EventEmitter socket error without
  // an 'error' listener is thrown by Node and crashes the ENTIRE API
  // process—this occurred during brief Redis outages.
  consumer.on("error", (err) => {
    if (stopping) return; // Expected socket error during shutdown; stay quiet
    console.error("entry event consumer Redis error:", err);
  });
  try {
    await consumer.connect();
    await recoverQueues();
  } catch (error) {
    if (consumer.isOpen) consumer.destroy();
    throw error;
  }

  const loop = (async () => {
    while (!stopping) {
      try {
        // Check processing first in case the move or acknowledgement committed
        // just before the Redis connection dropped.
        if ((await redis.lLen(PROCESSING_KEY)) === 0) {
          if (stopping) break;
          await consumer.blMove(QUEUE_KEY, PROCESSING_KEY, "RIGHT", "LEFT", 1);
        }
        if (stopping) break;
        const raw = await redis.eval(READ_PROCESSING, {
          keys: [PROCESSING_KEY, erasedUsersKey],
          arguments: [new ObjectId().toHexString()],
        });
        if (typeof raw !== "string") continue;

        let parsed: QueuedEvent | undefined;
        try {
          parsed = JSON.parse(raw) as QueuedEvent;
        } catch {
          // The raw payload can contain member data.
        }
        if (
          typeof parsed?.at !== "string" ||
          !Number.isFinite(Date.parse(parsed.at))
        ) {
          console.error("Invalid entry event moved to the dead-letter list");
          const eventId =
            typeof parsed?.eventId === "string" && parsed.eventId
              ? parsed.eventId
              : undefined;
          // The erasure scrub cannot read undecodable text, so keep none of it.
          await finishProcessing(
            raw,
            eventId,
            parsed ? raw : JSON.stringify({ undecodableBytes: raw.length }),
          );
          continue;
        }

        const deadLetter = await writeEvent(parsed);
        if (!stopping) await finishProcessing(raw, parsed.eventId, deadLetter);
      } catch (err) {
        if (stopping) break;
        console.error("entry event consumer failed; retrying:", err);
        await wait(RETRY_DELAY_MS);
      }
    }
    running = false;
  })();

  // An event that cannot be persisted must not return to the queue head forever:
  // one bad record would stop the entire turnstile event stream.
  async function writeEvent(queued: QueuedEvent): Promise<string | undefined> {
    const { eventId, ...original } = queued;
    const id = new ObjectId(eventId);
    const userId =
      typeof original.userId === "string" ? toObjectId(original.userId) : null;
    const events = db.collection("entry_events");
    let event = original;
    const insert = async () => {
      try {
        await events.insertOne({
          source: "qr",
          actorId: null,
          actorName: null,
          staffReason: null,
          ...event,
          _id: id,
          at: new Date(event.at),
        });
      } catch (error) {
        if (!isDuplicateKeyError(error)) throw error;
      }
    };
    let anonymous = !userId;
    for (let attempt = 1; attempt <= MAX_WRITE_ATTEMPTS; attempt++) {
      try {
        if (anonymous || !userId) {
          await insert();
        } else {
          // Keep the registration through the post-insert check so account
          // erasure and event persistence cannot overtake one another.
          await withAccountEventWrite(userId, id, async () => {
            await insert();
            const member = await userCollection().findOne(
              { _id: userId, erasureRequestId: { $exists: false } },
              { projection: { _id: 1 } },
            );
            if (!member) {
              await events.updateOne(
                { _id: id, userId: original.userId },
                { $set: anonymousMember },
              );
            }
          });
        }
        return;
      } catch (error) {
        if (error instanceof AccountUnavailableError) {
          anonymous = true;
          event = { ...original, ...anonymousMember };
          continue;
        }
        console.error("Entry event persistence failed; retrying:", error);
        if (stopping) break;
        if (attempt < MAX_WRITE_ATTEMPTS) await wait(RETRY_DELAY_MS);
      }
    }

    if (userId && !anonymous) {
      try {
        anonymous = !(await userCollection().findOne(
          { _id: userId },
          { projection: { _id: 1 } },
        ));
      } catch {
        // Account state could not be established.
        anonymous = true;
      }
    }
    if (stopping) return;
    console.error("Entry event moved to the dead-letter list");
    return JSON.stringify({
      ...event,
      ...(anonymous ? anonymousMember : {}),
      eventId: id.toHexString(),
    });
  }

  return {
    async stop() {
      stopping = true;
      // Disconnect so a stopped consumer cannot take another queued event.
      if (consumer.isOpen) consumer.destroy();
      await Promise.race([loop, wait(2000)]);
    },
    isHealthy() {
      return running && !stopping && consumer.isReady;
    },
  };
}
