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
const DEAD_LETTER_KEY = "og:entry-events:dead";
const scrubKey = (key: string) => `${key}:scrubbing`;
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

const BEGIN_SCRUB = `
if redis.call('exists', KEYS[3], KEYS[4]) > 0 then return 0 end
for i = 1, 2 do
  if redis.call('exists', KEYS[i]) == 1 then
    redis.call('rename', KEYS[i], KEYS[i + 2])
  end
end
return 1
`;

const SCRUB_BATCH =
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

const POP_EVENT =
  REDACT_EVENT +
  `
local raw = redis.call('rpop', KEYS[2]) or redis.call('rpop', KEYS[1])
if raw then return redact(raw, KEYS[3]) end
`;

async function drainScrub(key: string): Promise<void> {
  const keys = [key, scrubKey(key), erasedUsersKey];
  const args = [String(SCRUB_BATCH_SIZE)];
  while (await redis.eval(SCRUB_BATCH, { keys, arguments: args })) {
    // Each batch releases Redis so producers and passage can continue.
  }
}

export async function scrubQueuedEntryEvents(userId: string): Promise<void> {
  await redis.sAdd(erasedUsersKey, userId);
  const keys = [
    QUEUE_KEY,
    DEAD_LETTER_KEY,
    scrubKey(QUEUE_KEY),
    scrubKey(DEAD_LETTER_KEY),
  ];
  for (;;) {
    const started = await redis.eval(BEGIN_SCRUB, { keys });
    await Promise.all([drainScrub(QUEUE_KEY), drainScrub(DEAD_LETTER_KEY)]);
    if (started) return;
  }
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

// Consumes queued turnstile events in the background and writes them to entry_events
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
  await consumer.connect();

  const loop = (async () => {
    while (!stopping) {
      // Guard the ENTIRE loop: brPop rejects when the connection drops, and an
      // unhandled promise would crash the entire API process in Node.
      try {
        const raw = await consumer.eval(POP_EVENT, {
          keys: [QUEUE_KEY, scrubKey(QUEUE_KEY), erasedUsersKey],
        });
        if (typeof raw !== "string") {
          await wait(100);
          continue;
        }

        let parsed: QueuedEvent;
        try {
          parsed = JSON.parse(raw) as QueuedEvent;
          if (!parsed || typeof parsed.at !== "string") {
            throw new Error("Queued entry event has no timestamp.");
          }
        } catch (err) {
          // Do not log raw: the content may contain member identity data (PII)
          console.error("unparseable entry event skipped:", err);
          continue;
        }

        await writeEvent(parsed);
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
  async function writeEvent(queued: QueuedEvent): Promise<void> {
    const { eventId, ...original } = queued;
    const id = (eventId && toObjectId(eventId)) || new ObjectId();
    const userId = original.userId ? toObjectId(original.userId) : null;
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
          await withAccountEventWrite(userId, id, insert);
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
    if (!stopping) console.error("Entry event moved to the dead-letter list");
    await pushEvent(stopping ? QUEUE_KEY : DEAD_LETTER_KEY, {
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
      return running && !stopping;
    },
  };
}
