import { and, eq, isNull, lt, ne, sql } from 'drizzle-orm';
import { db } from '@/db';
import { sessionEvents, tasks } from '@/db/schema';

export const RETENTION_DAYS = 90;
export const RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000;

export async function runRetentionJob(opts?: {
  now?: Date;
  clockSkewMs?: number;
  projectId?: string;
}): Promise<{ prunedEvents: number; archivedTasks: number }> {
  const effectiveNow = new Date((opts?.now?.getTime() ?? Date.now()) + (opts?.clockSkewMs ?? 0));
  const cutoff = new Date(effectiveNow.getTime() - RETENTION_MS);

  const eventWhere = opts?.projectId
    ? and(
        eq(sessionEvents.projectId, opts.projectId),
        lt(sessionEvents.createdAt, cutoff),
        sql`NOT (COALESCE(${sessionEvents.payload}->>'pruned', 'false') = 'true')`
      )
    : and(
        lt(sessionEvents.createdAt, cutoff),
        sql`NOT (COALESCE(${sessionEvents.payload}->>'pruned', 'false') = 'true')`
      );

  const prunedRows = await db
    .update(sessionEvents)
    .set({ payload: { pruned: true } })
    .where(eventWhere)
    .returning({ id: sessionEvents.id });

  const taskWhere = opts?.projectId
    ? and(
        eq(tasks.projectId, opts.projectId),
        eq(tasks.status, 'done'),
        lt(tasks.updatedAt, cutoff),
        isNull(tasks.archivedAt),
        ne(tasks.id, '')
      )
    : and(
        eq(tasks.status, 'done'),
        lt(tasks.updatedAt, cutoff),
        isNull(tasks.archivedAt),
        ne(tasks.id, '')
      );

  const archivedRows = await db
    .update(tasks)
    .set({ archivedAt: effectiveNow })
    .where(taskWhere)
    .returning({ id: tasks.id });

  return {
    prunedEvents: prunedRows.length,
    archivedTasks: archivedRows.length,
  };
}
