import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, gt } from 'drizzle-orm';
import { db } from '@/db';
import {
  consumerOffsets,
  profiles,
  projects,
  sessionEvents,
  sessionSummaries,
  sessions,
  taskActivity,
  tasks,
} from '@/db/schema';
import { findNextTask } from './board';

export const MAX_SUMMARY_WORDS = 120;

export function trimToWordLimit(text: string, maxWords = MAX_SUMMARY_WORDS): string {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) return words.join(' ');
  return `${words.slice(0, maxWords - 1).join(' ')}…`;
}

export async function drainSummaryConsumer(projectId: string): Promise<{
  processed: number;
  lastSeq: number;
}> {
  const batchResult = await db.transaction(async (tx) => {
    const [proj] = await tx
      .select()
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    if (!proj) return { count: 0, lastSeq: 0 };

    await tx
      .insert(consumerOffsets)
      .values({ consumer: 'summary', projectId, lastSeq: 0 })
      .onConflictDoNothing();

    const [offsetRow] = await tx
      .select()
      .from(consumerOffsets)
      .where(and(eq(consumerOffsets.consumer, 'summary'), eq(consumerOffsets.projectId, projectId)))
      .for('update');

    const cursorSeq = Number(offsetRow?.lastSeq ?? 0);

    const newEvents = await tx
      .select()
      .from(sessionEvents)
      .where(and(eq(sessionEvents.projectId, projectId), gt(sessionEvents.seq, cursorSeq)))
      .orderBy(asc(sessionEvents.seq));

    if (newEvents.length === 0) {
      return { count: 0, lastSeq: cursorSeq };
    }

    const maxSeq = Number(newEvents[newEvents.length - 1].seq);

    const subagentIds = new Set(
      (
        await tx
          .select({ externalSessionId: sessions.externalSessionId })
          .from(sessions)
          .where(and(eq(sessions.projectId, projectId), eq(sessions.isSubagent, true)))
      ).map((s) => s.externalSessionId)
    );

    const primarySessions = await tx
      .select()
      .from(sessions)
      .where(
        proj.captureSubagents
          ? eq(sessions.projectId, projectId)
          : and(eq(sessions.projectId, projectId), eq(sessions.isSubagent, false))
      )
      .orderBy(desc(sessions.lastEventAt));

    const openOtherSessions = primarySessions
      .filter((s) => !s.endedAt)
      .slice(1)
      .map((s) => `${s.sourceTool}:${s.externalSessionId}`);

    const targetSession = primarySessions[0];
    const targetSessionId =
      targetSession?.externalSessionId ?? newEvents[newEvents.length - 1].sessionId;

    const recentEvents = await tx
      .select()
      .from(sessionEvents)
      .where(eq(sessionEvents.projectId, projectId))
      .orderBy(desc(sessionEvents.seq))
      .limit(100);

    const filteredEvents = recentEvents
      .filter((e) => proj.captureSubagents || !subagentIds.has(e.sessionId))
      .reverse();

    const sessionSpecific = filteredEvents.filter((e) => e.sessionId === targetSessionId);
    const sourceEvents = sessionSpecific.length > 0 ? sessionSpecific : filteredEvents;

    let latestPrompt = '';
    const editedFiles: string[] = [];
    let lastCommand = '';
    let latestCommit = '';
    let latestFinal = '';
    let lastError = '';
    let latestNext = '';

    for (const ev of sourceEvents) {
      const p = (ev.payload ?? {}) as Record<string, unknown>;
      if (ev.type === 'prompt' && typeof p.content === 'string') {
        latestPrompt = p.content.slice(0, 140);
      } else if (ev.type === 'file_edit') {
        const f = String(p.file ?? '').trim();
        if (f) {
          const idx = editedFiles.indexOf(f);
          if (idx >= 0) editedFiles.splice(idx, 1);
          editedFiles.push(f);
        }
      } else if (ev.type === 'command') {
        const cmd = String(p.command ?? '').trim();
        const code = typeof p.exitCode === 'number' ? p.exitCode : 0;
        if (cmd) {
          lastCommand = code === 0 ? `Command passed (${cmd})` : `Command failed (${cmd})`;
        }
      } else if (ev.type === 'error') {
        lastError = String(p.content ?? p.message ?? '').slice(0, 120);
      } else if (ev.type === 'commit') {
        latestCommit = String(p.message ?? p.content ?? '').slice(0, 120);
      } else if (ev.type === 'assistant_final') {
        latestFinal = String(p.content ?? p.message ?? '').slice(0, 140);
      }
      const txt = String(p.content ?? p.message ?? '');
      const todoMatch = /(?:TODO|Next(?:\s+step)?|Blocked)\s*[:\-]\s*([^\n.]+)/i.exec(txt);
      if (todoMatch) latestNext = todoMatch[0].slice(0, 100);
    }

    // Recent task state changes from filtered events or latest task_activity
    const recentTaskActivities = await tx
      .select({
        identifier: tasks.identifier,
        newValue: taskActivity.newValue,
      })
      .from(taskActivity)
      .innerJoin(tasks, eq(tasks.id, taskActivity.taskId))
      .where(and(eq(taskActivity.projectId, projectId), eq(taskActivity.field, 'state')))
      .orderBy(desc(taskActivity.createdAt))
      .limit(3);

    const parts: string[] = [`Working on ${proj.name}:`];
    if (latestPrompt) parts.push(`${latestPrompt.replace(/[.!?]+$/, '')}.`);
    if (editedFiles.length > 0) {
      const mostRecentFirst = [...editedFiles].reverse().slice(0, 3);
      parts.push(`Edited ${mostRecentFirst.join(', ')}.`);
    }
    if (recentTaskActivities.length > 0) {
      const taskSummary = recentTaskActivities
        .map((a) => `${a.identifier} -> ${a.newValue}`)
        .join(', ');
      parts.push(`Tasks: ${taskSummary}.`);
    }
    if (lastError) {
      parts.push(`Error: ${lastError.replace(/[.!?]+$/, '')}.`);
    } else if (lastCommand) {
      parts.push(`${lastCommand}.`);
    }
    if (latestCommit) parts.push(`Latest commit: ${latestCommit}.`);
    if (latestFinal) parts.push(`${latestFinal.replace(/[.!?]+$/, '')}.`);
    if (latestNext) parts.push(`Next: ${latestNext}.`);
    if (openOtherSessions.length > 0) {
      parts.push(`Parallel sessions open: ${openOtherSessions.slice(0, 3).join(', ')}.`);
    }

    const summary = trimToWordLimit(parts.join(' '), MAX_SUMMARY_WORDS);

    await tx
      .insert(sessionSummaries)
      .values({
        id: `sum-${randomUUID().slice(0, 10)}`,
        userId: proj.userId,
        projectId,
        sessionId: targetSessionId,
        summary,
        lastEventSeq: maxSeq,
        parallelSessions: openOtherSessions,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [sessionSummaries.projectId, sessionSummaries.sessionId],
        set: {
          summary,
          lastEventSeq: maxSeq,
          parallelSessions: openOtherSessions,
          updatedAt: new Date(),
        },
      });

    await tx
      .update(projects)
      .set({ summary, updatedAt: new Date() })
      .where(eq(projects.id, projectId));

    // Refresh first entry of profile.dynamic with latest summary
    const [prof] = await tx
      .select()
      .from(profiles)
      .where(eq(profiles.projectId, projectId))
      .limit(1);
    if (prof) {
      const filteredDyn = prof.dynamic.filter((line) => !line.startsWith('Working on '));
      await tx
        .update(profiles)
        .set({
          dynamic: [summary, ...filteredDyn].slice(0, 5),
          updatedAt: new Date(),
        })
        .where(eq(profiles.projectId, projectId));
    }

    await tx
      .update(consumerOffsets)
      .set({
        lastSeq: maxSeq,
        lastError: null,
        updatedAt: new Date(),
      })
      .where(
        and(eq(consumerOffsets.consumer, 'summary'), eq(consumerOffsets.projectId, projectId))
      );

    return { count: newEvents.length, lastSeq: maxSeq };
  });

  // Also ensure next_task calculation succeeds gracefully
  await findNextTask(projectId).catch(() => null);

  return {
    processed: batchResult.count,
    lastSeq: batchResult.lastSeq,
  };
}
