import type { DeviceDirection, GateRejectCode } from "@opengym/shared";
import { ObjectId } from "mongodb";
import {
  db,
  isDuplicateKeyError,
  toObjectId,
  userCollection,
} from "../../core/db.js";
import { redis } from "../../core/redis.js";

const QUEUE_KEY = "og:entry-events";
const DEAD_LETTER_KEY = "og:entry-events:dead";

// Redis runs this script without interleaving pushes or pops, so each
// replacement keeps its original position and malformed payloads are untouched.
const SCRUB_QUEUED_EVENTS = `
for _, key in ipairs(KEYS) do
  for i, raw in ipairs(redis.call('lrange', key, 0, -1)) do
    local ok, event = pcall(cjson.decode, raw)
    if ok and type(event) == 'table' and event.userId == ARGV[1] then
      event.userId = cjson.null
      event.memberName = cjson.null
      redis.call('lset', key, i - 1, cjson.encode(event))
    end
  end
end
`;

export async function scrubQueuedEntryEvents(userId: string): Promise<void> {
  await redis.eval(SCRUB_QUEUED_EVENTS, {
    keys: [QUEUE_KEY, DEAD_LETTER_KEY],
    arguments: [userId],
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
  const serialized = JSON.stringify({
    ...ev,
    source: "qr",
    actorId: null,
    actorName: null,
    staffReason: null,
    at: ev.at.toISOString(),
  });
  redis.lPush(QUEUE_KEY, serialized).catch(console.error);
}

type QueuedEvent = Omit<EntryEventInput, "at"> & { at: string };

const anonymousMember = { userId: null, memberName: null };

async function userExists(userId: ObjectId): Promise<boolean> {
  return Boolean(
    await userCollection().findOne({ _id: userId }, { projection: { _id: 1 } }),
  );
}

async function anonymizeDeletedMember(
  event: QueuedEvent,
  userId: ObjectId | null,
): Promise<QueuedEvent> {
  return userId && !(await userExists(userId))
    ? { ...event, ...anonymousMember }
    : event;
}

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
        const result = await consumer.brPop(QUEUE_KEY, 5);
        if (!result) {
          continue;
        }
        const raw = result.element;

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
    const id = new ObjectId();
    const userId = queued.userId ? toObjectId(queued.userId) : null;
    const events = db.collection("entry_events");
    let event = queued;
    let inserted = false;

    for (let attempt = 1; ; attempt++) {
      try {
        if (!inserted) {
          event = await anonymizeDeletedMember(event, userId);
          try {
            await events.insertOne({
              ...event,
              _id: id,
              at: new Date(event.at),
            });
          } catch (error) {
            // A previous attempt may have committed before its response was lost.
            if (!isDuplicateKeyError(error)) throw error;
          }
          inserted = true;
        }
        // Erasure deletes the user before scrubbing events. This covers an
        // insert that lands after its sweep has already passed.
        if (userId && !(await userExists(userId))) {
          await events.updateOne({ _id: id }, { $set: anonymousMember });
        }
        return;
      } catch (error) {
        console.error("Entry event persistence failed; retrying:", error);
        if (stopping || (!inserted && attempt >= MAX_WRITE_ATTEMPTS)) break;
        await wait(RETRY_DELAY_MS);
      }
    }

    // A failed post-insert check must never queue a second copy of the row.
    if (inserted) return;
    try {
      event = await anonymizeDeletedMember(event, userId);
    } catch (error) {
      // Unavailable storage does not establish that the account was deleted.
      console.error("Entry event fallback could not check the member:", error);
    }
    if (!stopping) console.error("Entry event moved to the dead-letter list");
    await redis.lPush(
      stopping ? QUEUE_KEY : DEAD_LETTER_KEY,
      JSON.stringify(event),
    );
  }

  return {
    async stop() {
      stopping = true;
      // QUIT can sit behind BRPOP. Disconnect so a stopped consumer cannot
      // take the next event while waiting to shut down.
      if (consumer.isOpen) consumer.destroy();
      await Promise.race([loop, wait(2000)]);
    },
    isHealthy() {
      return running && !stopping;
    },
  };
}
