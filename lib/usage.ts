import { and, eq } from 'drizzle-orm';
import { db } from '@/db';
import { usageCounters } from '@/db/schema';

export const DAILY_LIMITS = {
  events: 20_000,
  bytes: 50 * 1024 * 1024,
  searches: 2_000,
} as const;

export function getUtcDateKey(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export async function getUserDailyUsage(userId: string, now = new Date()) {
  const usageDate = getUtcDateKey(now);
  const [row] = await db
    .select()
    .from(usageCounters)
    .where(and(eq(usageCounters.userId, userId), eq(usageCounters.usageDate, usageDate)))
    .limit(1);

  return {
    usageDate,
    eventsCount: row?.eventsCount ?? 0,
    bytesCount: row?.bytesCount ?? 0,
    searchesCount: row?.searchesCount ?? 0,
    limits: DAILY_LIMITS,
  };
}

export async function checkAndIncrementUsage(
  userId: string,
  delta: { events?: number; bytes?: number; searches?: number; now?: Date }
): Promise<{
  allowed: boolean;
  reason?: string;
  eventsCount: number;
  bytesCount: number;
  searchesCount: number;
  limits: typeof DAILY_LIMITS;
}> {
  const now = delta.now ?? new Date();
  const usageDate = getUtcDateKey(now);
  const addEvents = Math.max(0, Math.floor(delta.events ?? 0));
  const addBytes = Math.max(0, Math.floor(delta.bytes ?? 0));
  const addSearches = Math.max(0, Math.floor(delta.searches ?? 0));

  return db.transaction(async (tx) => {
    await tx
      .insert(usageCounters)
      .values({
        userId,
        usageDate,
        eventsCount: 0,
        bytesCount: 0,
        searchesCount: 0,
        updatedAt: now,
      })
      .onConflictDoNothing();

    const [row] = await tx
      .select()
      .from(usageCounters)
      .where(and(eq(usageCounters.userId, userId), eq(usageCounters.usageDate, usageDate)))
      .for('update');

    const currentEvents = row?.eventsCount ?? 0;
    const currentBytes = row?.bytesCount ?? 0;
    const currentSearches = row?.searchesCount ?? 0;

    if (addEvents > 0 && currentEvents + addEvents > DAILY_LIMITS.events) {
      return {
        allowed: false,
        reason: `Daily event cap reached (${DAILY_LIMITS.events}/day)`,
        eventsCount: currentEvents,
        bytesCount: currentBytes,
        searchesCount: currentSearches,
        limits: DAILY_LIMITS,
      };
    }
    if (addBytes > 0 && currentBytes + addBytes > DAILY_LIMITS.bytes) {
      return {
        allowed: false,
        reason: `Daily capture byte cap reached (${DAILY_LIMITS.bytes} bytes/day)`,
        eventsCount: currentEvents,
        bytesCount: currentBytes,
        searchesCount: currentSearches,
        limits: DAILY_LIMITS,
      };
    }
    if (addSearches > 0 && currentSearches + addSearches > DAILY_LIMITS.searches) {
      return {
        allowed: false,
        reason: `Daily search cap reached (${DAILY_LIMITS.searches}/day)`,
        eventsCount: currentEvents,
        bytesCount: currentBytes,
        searchesCount: currentSearches,
        limits: DAILY_LIMITS,
      };
    }

    const nextEvents = currentEvents + addEvents;
    const nextBytes = currentBytes + addBytes;
    const nextSearches = currentSearches + addSearches;

    await tx
      .update(usageCounters)
      .set({
        eventsCount: nextEvents,
        bytesCount: nextBytes,
        searchesCount: nextSearches,
        updatedAt: now,
      })
      .where(and(eq(usageCounters.userId, userId), eq(usageCounters.usageDate, usageDate)));

    return {
      allowed: true,
      eventsCount: nextEvents,
      bytesCount: nextBytes,
      searchesCount: nextSearches,
      limits: DAILY_LIMITS,
    };
  });
}
