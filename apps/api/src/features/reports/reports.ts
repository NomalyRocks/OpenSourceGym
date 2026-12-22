import type {
  ChainGymSummary,
  ChainSummary,
  EntryTrend,
  EntryTrendPoint,
  ReportSummary,
} from "@opengym/shared";
import { ObjectId, type Db, type Document } from "mongodb";
import { db } from "../../core/db.js";
import { getOccupancy } from "../gyms/occupancy.js";
import type { GymDoc } from "../gyms/gyms.js";
import { env } from "../../core/env.js";
import {
  countFrozenMembers,
  excludeFrozenMembersStages,
} from "../freeze/frozenMembers.js";
import { visibleSubscriptionFilter } from "../subscriptions/subscriptionVisibility.js";

/** Maximum report range—limits the number of chart buckets. */
export const MAX_REPORT_RANGE_DAYS = 366;

const DAY_MS = 24 * 60 * 60 * 1000;
const RENEWAL_WINDOW_DAYS = 7;

/**
 * Returns an instant's calendar day in the given time zone as `YYYY-MM-DD`.
 * `en-CA` produces exactly this format, avoiding manual component assembly.
 */
export function localDayLabel(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(at);
}

/** True for a real calendar date written as `YYYY-MM-DD`. */
export function isDayLabel(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [year, month, day] = [
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
  ];
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

/**
 * First instant of the local day `label` in the time zone. Binary search on
 * {@link localDayLabel}, which only ever moves forward with the instant, so it
 * holds across daylight-saving changes, including zones whose clock skips
 * midnight (the day then starts at the first instant that exists). Offsets
 * range from -12 h to +14 h, so +-24 h around the UTC midnight brackets it.
 */
function startOfLocalDay(label: string, timeZone: string): Date {
  const [year, month, day] = label.split("-").map(Number);
  const utcMidnight = Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1);
  let low = utcMidnight - DAY_MS; // local label is earlier than `label`
  let high = utcMidnight + DAY_MS; // local label is `label` or later
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (localDayLabel(new Date(mid), timeZone) >= label) high = mid;
    else low = mid;
  }
  return new Date(high);
}

/**
 * UTC range of one local day: `from` inclusive, `to` exclusive (the start of
 * the next local day). A day is 23 or 25 hours long where the clocks change,
 * which a fixed 24 h window would get wrong.
 */
export function localDayRange(
  label: string,
  timeZone: string,
): { from: Date; to: Date } {
  return {
    from: startOfLocalDay(label, timeZone),
    to: startOfLocalDay(nextDayLabel(label), timeZone),
  };
}

/**
 * Produces labels for the local days covered by the range, in order.
 *
 * Step through the label itself, not the timestamp: "add 24 hours" skips or
 * repeats a day across daylight-saving transitions. Advancing by calendar day
 * is independent of time-zone rules.
 */
export function dayLabels(from: Date, to: Date, timeZone: string): string[] {
  const labels: string[] = [];
  const last = localDayLabel(to, timeZone);
  let current = localDayLabel(from, timeZone);

  // A malformed range must not become an infinite loop; cap it at the bucket limit.
  for (let guard = 0; guard <= MAX_REPORT_RANGE_DAYS; guard++) {
    labels.push(current);
    if (current >= last) break;
    current = nextDayLabel(current);
  }
  return labels;
}

function nextDayLabel(label: string): string {
  const [year, month, day] = label.split("-").map(Number);
  const next = new Date(Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1));
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString().slice(0, 10);
}

async function countFrom(
  database: Db,
  collection: string,
  pipeline: Document[],
): Promise<number> {
  const [result] = await database
    .collection(collection)
    .aggregate<{ n: number }>([...pipeline, { $count: "n" }])
    .toArray();
  return result?.n ?? 0;
}

/**
 * Looks at the end of the member's LATEST subscription. Counting "any active
 * subscription" with `distinct` would mislead: a member with a newer package
 * appended would still appear as "renewal approaching."
 */
function latestEndPipeline(match: Document): Document[] {
  return [
    { $group: { _id: "$userId", latestEnd: { $max: "$endsAt" } } },
    { $match: { latestEnd: match } },
  ];
}

/** Visible periods, restricted to this gym when one is specified. */
export function gymScopeStages(gymId?: string | undefined): Document[] {
  return [
    {
      $match: {
        ...visibleSubscriptionFilter,
        ...(gymId ? { gymIds: new ObjectId(gymId) } : {}),
      },
    },
  ];
}

/**
 * Number of unique members whose latest subscription (for the gym, when given)
 * ends within the next seven days.
 */
export async function countRenewalsDue(
  database: Db = db,
  now = new Date(),
  gymId?: string,
): Promise<number> {
  return countFrom(database, "subscriptions", [
    ...(await excludeFrozenMembersStages(database)),
    ...gymScopeStages(gymId),
    ...latestEndPipeline({
      $gte: now,
      $lte: new Date(now.getTime() + RENEWAL_WINDOW_DAYS * DAY_MS),
    }),
  ]);
}

/**
 * Number of unique members with an active subscription now. Frozen members
 * are excluded - they are counted by {@link countFrozenMembers} instead.
 */
export async function countActiveMembers(
  database: Db = db,
  now = new Date(),
  gymId?: string,
): Promise<number> {
  return countFrom(database, "subscriptions", [
    ...(await excludeFrozenMembersStages(database)),
    ...gymScopeStages(gymId),
    { $match: { startsAt: { $lte: now }, endsAt: { $gte: now } } },
    { $group: { _id: "$userId" } },
  ]);
}

export interface ReportRangeInput {
  from: Date;
  to: Date;
}

/**
 * Shared lapsed definition for the summary, list, and CSV export. The latest
 * end at this gym must remain in the range, so even a future renewal excludes
 * the member. An open freeze means paused, not lapsed.
 */
export async function lapsedMembersStages(
  { from, to }: ReportRangeInput,
  gymId: string,
  database: Db = db,
): Promise<Document[]> {
  return [
    ...(await excludeFrozenMembersStages(database)),
    ...gymScopeStages(gymId),
    ...latestEndPipeline({ $gte: from, $lte: to }),
  ];
}

export async function buildReportSummary(
  { from, to }: ReportRangeInput,
  gymId: string,
  database: Db = db,
  now = new Date(),
): Promise<ReportSummary> {
  const [
    activeMembers,
    renewalsDue,
    newMembers,
    newSubscriptions,
    lapsedMembers,
    frozen,
    entries,
  ] = await Promise.all([
    countActiveMembers(database, now, gymId),
    countRenewalsDue(database, now, gymId),
    // Accounts are chain-wide, so "new members" of a gym are the members who
    // registered in the range AND hold a subscription period for this gym.
    countFrom(database, "subscriptions", [
      ...gymScopeStages(gymId),
      { $group: { _id: "$userId" } },
      {
        $lookup: {
          from: "user",
          localField: "_id",
          foreignField: "_id",
          as: "userDocs",
        },
      },
      {
        $match: {
          "userDocs.createdAt": { $gte: from, $lte: to },
          "userDocs.role": "member",
        },
      },
    ]),
    database.collection("subscriptions").countDocuments({
      gymIds: new ObjectId(gymId),
      createdAt: { $gte: from, $lte: to },
      ...visibleSubscriptionFilter,
    }),
    lapsedMembersStages({ from, to }, gymId, database).then((stages) =>
      countFrom(database, "subscriptions", stages),
    ),
    countFrozenMembers(database, now),
    aggregateEntryTotals(database, from, to, gymId),
  ]);

  return {
    range: { from: from.toISOString(), to: to.toISOString() },
    timeZone: env.reportsTimeZone,
    activeMembers,
    frozenMembers: frozen.byGym.get(gymId) ?? 0,
    newMembers,
    newSubscriptions,
    lapsedMembers,
    renewalsDue,
    entries,
  };
}

interface EntryTotals {
  total: number;
  allowed: number;
  denied: number;
  uniqueMembers: number;
}

/**
 * Totals and unique-member count are collected in one pass. Unique members are
 * not accumulated with `$addToSet`: the array could hit the document-size limit,
 * while a separate `$group` plus `$count` branch uses constant memory.
 */
async function aggregateEntryTotals(
  database: Db,
  from: Date,
  to: Date,
  gymId: string,
): Promise<EntryTotals> {
  const [result] = await database
    .collection("entry_events")
    .aggregate<{
      totals: { total: number; allowed: number }[];
      members: { n: number }[];
    }>([
      { $match: { gymId, at: { $gte: from, $lte: to } } },
      {
        $facet: {
          totals: [
            {
              $group: {
                _id: null,
                total: { $sum: 1 },
                allowed: {
                  $sum: { $cond: [{ $eq: ["$allowed", true] }, 1, 0] },
                },
              },
            },
          ],
          members: [
            { $match: { userId: { $ne: null } } },
            { $group: { _id: "$userId" } },
            { $count: "n" },
          ],
        },
      },
    ])
    .toArray();

  const total = result?.totals[0]?.total ?? 0;
  const allowed = result?.totals[0]?.allowed ?? 0;
  return {
    total,
    allowed,
    denied: total - allowed,
    uniqueMembers: result?.members[0]?.n ?? 0,
  };
}

export async function buildEntryTrend(
  { from, to }: ReportRangeInput,
  gymId: string,
  database: Db = db,
): Promise<EntryTrend> {
  const timeZone = env.reportsTimeZone;
  const rows = await database
    .collection("entry_events")
    .aggregate<{ _id: string; total: number; allowed: number }>([
      { $match: { gymId, at: { $gte: from, $lte: to } } },
      {
        $group: {
          // The bucket boundary is the gym's local day: grouping by UTC would
          // move events near midnight to an adjacent day.
          _id: {
            $dateToString: {
              date: "$at",
              format: "%Y-%m-%d",
              timezone: timeZone,
            },
          },
          total: { $sum: 1 },
          allowed: { $sum: { $cond: [{ $eq: ["$allowed", true] }, 1, 0] } },
        },
      },
    ])
    .toArray();

  const byDay = new Map(rows.map((row) => [row._id, row]));
  // Empty days also become points: missing buckets read as "no data" rather
  // than "nobody attended that day" and distort the chart trend.
  const points: EntryTrendPoint[] = dayLabels(from, to, timeZone).map(
    (date) => {
      const row = byDay.get(date);
      const total = row?.total ?? 0;
      const allowed = row?.allowed ?? 0;
      return { date, total, allowed, denied: total - allowed };
    },
  );

  return {
    range: { from: from.toISOString(), to: to.toISOString() },
    timeZone,
    points,
  };
}

/** Owner's chain summary: one row per gym plus the chain-wide unique member count. */
export async function buildChainSummary(
  { from, to }: ReportRangeInput,
  gyms: readonly GymDoc[],
  database: Db = db,
  now = new Date(),
): Promise<ChainSummary> {
  const frozen = await countFrozenMembers(database, now);
  const rows: ChainGymSummary[] = await Promise.all(
    gyms.map(async (gym) => {
      const gymId = gym._id.toHexString();
      const [activeMembers, renewalsDue, entries, inside] = await Promise.all([
        countActiveMembers(database, now, gymId),
        countRenewalsDue(database, now, gymId),
        aggregateEntryTotals(database, from, to, gymId),
        getOccupancy(gymId),
      ]);
      return {
        gymId,
        gymName: gym.name,
        active: gym.active,
        activeMembers,
        frozenMembers: frozen.byGym.get(gymId) ?? 0,
        renewalsDue,
        inside,
        entries,
      };
    }),
  );
  return {
    range: { from: from.toISOString(), to: to.toISOString() },
    timeZone: env.reportsTimeZone,
    activeMembers: await countActiveMembers(database, now),
    frozenMembers: frozen.chain,
    gyms: rows,
  };
}
