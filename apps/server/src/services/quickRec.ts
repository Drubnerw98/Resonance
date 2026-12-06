import { count, eq, gte } from "drizzle-orm";
import { db } from "../db/index.js";
import { quickRecCache, type QuickRecCacheRow } from "../db/schema.js";
import { env } from "../env.js";
import { generateQuickRec } from "./ai/quickRec.js";
import { nextUtcMidnight, tryConsumeDailyQuota } from "./rateLimit.js";

const PER_IP_DAILY_LIMIT = 10;
const UNKNOWN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type QuickRecType = "Film" | "Show" | "Book";

export type QuickRecResult =
  | {
      kind: "pick";
      title: string;
      type: QuickRecType;
      year: number | null;
      why: string;
    }
  | { kind: "unknown" }
  | { kind: "limited"; reason: "ip" | "cap" };

/** Lowercase, punctuation stripped, whitespace collapsed, no leading "the". */
export function normalizeQuickRecKey(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^the /, "");
}

/**
 * Cache first (free), then per-IP and global limits, then one model call.
 * Every generation's outcome is written back, including "unknown", so the
 * same input never costs twice (unknowns get a second chance after 7 days).
 */
export async function quickRec(
  inputTitle: string,
  ip: string,
): Promise<QuickRecResult> {
  const key = normalizeQuickRecKey(inputTitle);

  const cached = await db.query.quickRecCache.findFirst({
    where: eq(quickRecCache.normalizedKey, key),
  });
  if (cached && isFresh(cached)) return fromRow(cached);

  // IP before global: a refused IP must not burn a global slot, or one
  // abuser could exhaust the site-wide budget for everyone.
  if (!tryConsumeDailyQuota(`ip:${ip}:publicQuickRec`, PER_IP_DAILY_LIMIT)) {
    return { kind: "limited", reason: "ip" };
  }
  if (!(await tryConsumeGlobalGeneration(env.QUICK_REC_DAILY_CAP))) {
    return { kind: "limited", reason: "cap" };
  }

  const pick = await generateQuickRec(inputTitle);
  const values = pick
    ? {
        normalizedKey: key,
        inputTitle,
        result: "pick" as const,
        pickTitle: pick.cacheRow.normalizedData.title,
        pickType: pick.cacheRow.mediaType,
        pickYear: pick.cacheRow.normalizedData.year,
        why: pick.why,
        mediaCacheId: pick.cacheRow.id,
        createdAt: new Date(),
      }
    : {
        normalizedKey: key,
        inputTitle,
        result: "unknown" as const,
        pickTitle: null,
        pickType: null,
        pickYear: null,
        why: null,
        mediaCacheId: null,
        createdAt: new Date(),
      };
  const [row] = await db
    .insert(quickRecCache)
    .values(values)
    .onConflictDoUpdate({ target: quickRecCache.normalizedKey, set: values })
    .returning();
  return fromRow(row!);
}

function isFresh(row: QuickRecCacheRow): boolean {
  if (row.result === "pick") return true;
  return Date.now() - row.createdAt.getTime() < UNKNOWN_TTL_MS;
}

const TYPE_LABEL = { movie: "Film", tv: "Show", book: "Book" } as const;

function fromRow(row: QuickRecCacheRow): QuickRecResult {
  if (row.result === "unknown") return { kind: "unknown" };
  const type = row.pickType;
  if (type !== "movie" && type !== "tv" && type !== "book") {
    throw new Error(`quick_rec_cache ${row.id} has pick_type ${type}`);
  }
  return {
    kind: "pick",
    title: row.pickTitle!,
    type: TYPE_LABEL[type],
    year: row.pickYear,
    why: row.why!,
  };
}

// The global cap is the real spend guard, so unlike the per-user limits in
// rateLimit.ts it can't live purely in memory: Render's free tier spins the
// process down after 15 idle minutes, and every restart would hand out a
// fresh daily budget. The first check of each UTC day (per process) seeds
// the counter from today's quick_rec_cache writes; every generation writes
// exactly one row, so that count is the generations already spent today.
let globalDay: { resetAt: number; count: number } | null = null;

async function tryConsumeGlobalGeneration(cap: number): Promise<boolean> {
  if (!globalDay || globalDay.resetAt <= Date.now()) {
    const resetAt = nextUtcMidnight();
    const since = new Date(resetAt - 24 * 60 * 60 * 1000);
    const [res] = await db
      .select({ n: count() })
      .from(quickRecCache)
      .where(gte(quickRecCache.createdAt, since));
    // Another request may have seeded while we awaited; keep its count.
    if (!globalDay || globalDay.resetAt <= Date.now()) {
      globalDay = { resetAt, count: res?.n ?? 0 };
    }
  }
  if (globalDay.count >= cap) return false;
  globalDay.count += 1;
  return true;
}

/** Test-only: drop the in-process global counter. */
export function resetQuickRecGlobalCounter(): void {
  globalDay = null;
}
