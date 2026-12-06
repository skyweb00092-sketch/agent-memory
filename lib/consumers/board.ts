import { randomUUID } from 'node:crypto';
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import { db } from '@/db';
import {
  consumerOffsets,
  projects,
  sessionEvents,
  taskActivity,
  taskDependencies,
  taskLinks,
  tasks,
  workflowStates,
} from '@/db/schema';
import { ensureWorkflowStatesForProject } from '@/lib/events/bus';

const CLOSING_RE =
  /\b(?:close[sd]?|closing|fix(?:e[sd])?|fixing|resolve[sd]?|resolving|complete[sd]?|completing|implement(?:ed|ing|s)?)\s+([A-Z]{1,10}-\d+)\b/gi;
const NON_CLOSING_RE =
  /\b(?:refs?|references|part\s+of|contributes\s+to|towards?)\s+([A-Z]{1,10}-\d+)\b/gi;
const RELATION_RE = /\brelated?\s+to\s+([A-Z]{1,10}-\d+)\b/gi;
const SKIP_RE = /\b(?:skip|ignore)\s+([A-Z]{1,10}-\d+)\b/gi;

export interface ParsedMagicRefs {
  skipped: Set<string>;
  closes: Set<string>;
  references: Set<string>;
  relates: Set<string>;
}

export function parseGitMagicWords(message: string): ParsedMagicRefs {
  const skipped = new Set<string>();
  const closes = new Set<string>();
  const references = new Set<string>();
  const relates = new Set<string>();

  for (const m of message.matchAll(SKIP_RE)) {
    skipped.add(m[1].toUpperCase());
  }
  for (const m of message.matchAll(CLOSING_RE)) {
    const id = m[1].toUpperCase();
    if (!skipped.has(id)) closes.add(id);
  }
  for (const m of message.matchAll(NON_CLOSING_RE)) {
    const id = m[1].toUpperCase();
    if (!skipped.has(id) && !closes.has(id)) references.add(id);
  }
  for (const m of message.matchAll(RELATION_RE)) {
    const id = m[1].toUpperCase();
    if (!skipped.has(id) && !closes.has(id) && !references.has(id)) relates.add(id);
  }

  return { skipped, closes, references, relates };
}

function legacyStatusForState(name: string, category: string): string {
  if (category === 'completed') return 'done';
  if (category === 'canceled') return 'canceled';
  if (category === 'started') {
    return name.toLowerCase() === 'blocked' ? 'blocked' : 'in_progress';
  }
  return 'todo';
}

function findTargetWorkflowState(
  states: Array<{ id: string; name: string; category: string; position: number }>,
  requestedState?: string,
  requestedCategory?: string
) {
  if (requestedState) {
    const lower = requestedState.trim().toLowerCase();
    const byName = states.find((s) => s.name.toLowerCase() === lower);
    if (byName) return byName;
    if (lower === 'in_progress' || lower === 'in progress') {
      const s = states.find((x) => x.name.toLowerCase() === 'in progress');
      if (s) return s;
    }
    if (lower === 'todo') {
      const s = states.find((x) => x.category === 'unstarted');
      if (s) return s;
    }
    if (lower === 'done' || lower === 'completed') {
      const s = states.find((x) => x.category === 'completed');
      if (s) return s;
    }
    if (lower === 'blocked') {
      const s = states.find((x) => x.name.toLowerCase() === 'blocked');
      if (s) return s;
    }
    if (lower === 'triage') {
      const s = states.find((x) => x.category === 'triage');
      if (s) return s;
    }
    if (lower === 'backlog') {
      const s = states.find((x) => x.category === 'backlog');
      if (s) return s;
    }
    if (lower === 'canceled' || lower === 'cancelled') {
      const s = states.find((x) => x.category === 'canceled');
      if (s) return s;
    }
  }
  if (requestedCategory) {
    const byCat = states.find((s) => s.category === requestedCategory);
    if (byCat) return byCat;
  }
  return states.find((s) => s.category === 'unstarted') ?? states[0];
}

export async function drainBoardConsumer(projectId: string): Promise<{
  processed: number;
  lastSeq: number;
}> {
  let totalProcessed = 0;
  let lastSeq = 0;

  while (true) {
    const batchResult = await db.transaction(async (tx) => {
      const [proj] = await tx
        .select()
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1);
      if (!proj) {
        return { count: 0, lastSeq: 0, done: true };
      }

      const states = await ensureWorkflowStatesForProject(tx, projectId);
      const stateById = new Map(states.map((s) => [s.id, s]));

      await tx
        .insert(consumerOffsets)
        .values({ consumer: 'board', projectId, lastSeq: 0 })
        .onConflictDoNothing();

      const [offsetRow] = await tx
        .select()
        .from(consumerOffsets)
        .where(and(eq(consumerOffsets.consumer, 'board'), eq(consumerOffsets.projectId, projectId)))
        .for('update');

      const cursorSeq = Number(offsetRow?.lastSeq ?? 0);

      const events = await tx
        .select()
        .from(sessionEvents)
        .where(and(eq(sessionEvents.projectId, projectId), gt(sessionEvents.seq, cursorSeq)))
        .orderBy(asc(sessionEvents.seq))
        .limit(500);

      if (events.length === 0) {
        return { count: 0, lastSeq: cursorSeq, done: true };
      }

      let maxSeqProcessed = cursorSeq;

      for (const ev of events) {
        maxSeqProcessed = Number(ev.seq);
        const payload = (ev.payload ?? {}) as Record<string, unknown>;

        if (ev.type === 'task_change') {
          const action = String(payload.action ?? (payload.title ? 'create' : 'update_state'));
          const actorType = String(
            payload.actorType ?? (ev.sourceTool === 'dashboard' ? 'human' : 'ai')
          );
          const actorName = String(
            payload.actorName ??
              (actorType === 'human'
                ? 'user'
                : `${ev.sourceTool}${ev.modelName ? `:${ev.modelName}` : ''}`)
          );

          if (action === 'create') {
            // Skip duplicate replay of the same sourceEventId
            const [alreadyCreated] = await tx
              .select({ id: taskActivity.id })
              .from(taskActivity)
              .where(
                and(
                  eq(taskActivity.sourceEventId, ev.id),
                  eq(taskActivity.field, 'created')
                )
              )
              .limit(1);

            if (!alreadyCreated) {
              await tx.execute(
                sql`SELECT pg_advisory_xact_lock(hashtext(${`tasknum:${projectId}`}))`
              );
              const prefix = (proj.taskPrefix || 'AM').toUpperCase();
              const [maxNumRow] = await tx
                .select({
                  maxNum: sql<number>`COALESCE(MAX(${tasks.sequenceNumber}), 0)::int`,
                })
                .from(tasks)
                .where(eq(tasks.projectId, projectId));

              const requestedIdentifier =
                typeof payload.identifier === 'string' && payload.identifier.trim()
                  ? payload.identifier.trim().toUpperCase()
                  : null;

              let seqNum = Number(maxNumRow?.maxNum ?? 0) + 1;
              if (requestedIdentifier) {
                const m = /-(\d+)$/.exec(requestedIdentifier);
                if (m) seqNum = Math.max(seqNum, Number(m[1]));
              }
              const identifier = requestedIdentifier ?? `${prefix}-${seqNum}`;

              const [dupId] = await tx
                .select({ id: tasks.id })
                .from(tasks)
                .where(and(eq(tasks.projectId, projectId), eq(tasks.identifier, identifier)))
                .limit(1);

              const finalSeqNum = dupId ? Number(maxNumRow?.maxNum ?? 0) + 1 : seqNum;
              const finalIdentifier = dupId ? `${prefix}-${finalSeqNum}` : identifier;

              const defaultCategory = actorType === 'ai' ? 'triage' : 'unstarted';
              const targetState = findTargetWorkflowState(
                states,
                typeof payload.state === 'string' ? payload.state : undefined,
                defaultCategory
              );

              const taskId =
                typeof payload.taskId === 'string' && payload.taskId.trim()
                  ? payload.taskId.trim()
                  : `task-${randomUUID().slice(0, 10)}`;

              const initialNote =
                typeof payload.initialNote === 'string' && payload.initialNote.trim()
                  ? [payload.initialNote.trim()]
                  : [];

              const completedAt =
                targetState.category === 'completed' ? ev.occurredAt : null;

              await tx
                .insert(tasks)
                .values({
                  id: taskId,
                  projectId,
                  userId: ev.userId,
                  identifier: finalIdentifier,
                  title: String(payload.title ?? 'Untitled task').trim(),
                  description:
                    typeof payload.description === 'string' ? payload.description : null,
                  status: legacyStatusForState(targetState.name, targetState.category),
                  priority:
                    typeof payload.priority === 'string' ? payload.priority : 'medium',
                  contextNotes: initialNote,
                  unfinishedNotes: [],
                  approvalStatus:
                    actorType === 'ai' ? 'pending_approval' : 'user_approved',
                  workflowStateId: targetState.id,
                  sequenceNumber: finalSeqNum,
                  completedAt,
                  createdAt: ev.occurredAt,
                  updatedAt: ev.occurredAt,
                })
                .onConflictDoNothing();

              await tx
                .insert(taskActivity)
                .values({
                  id: `act-${randomUUID().slice(0, 10)}`,
                  taskId,
                  projectId,
                  field: 'created',
                  oldValue: null,
                  newValue: targetState.name,
                  actorType,
                  actorName,
                  sourceTool: ev.sourceTool,
                  sourceEventId: ev.id,
                  createdAt: ev.occurredAt,
                })
                .onConflictDoNothing();
            }
          } else if (
            action === 'update_state' ||
            action === 'approve' ||
            action === 'decline'
          ) {
            const targetId =
              typeof payload.taskId === 'string' ? payload.taskId.trim() : undefined;
            const targetIdentifier =
              typeof payload.identifier === 'string'
                ? payload.identifier.trim().toUpperCase()
                : undefined;

            const existingTask = targetId
              ? (
                  await tx
                    .select()
                    .from(tasks)
                    .where(and(eq(tasks.projectId, projectId), eq(tasks.id, targetId)))
                    .limit(1)
                )[0]
              : targetIdentifier
                ? (
                    await tx
                      .select()
                      .from(tasks)
                      .where(
                        and(
                          eq(tasks.projectId, projectId),
                          eq(tasks.identifier, targetIdentifier)
                        )
                      )
                      .limit(1)
                  )[0]
                : undefined;

            if (existingTask) {
              const requestedState =
                action === 'approve'
                  ? 'Todo'
                  : action === 'decline'
                    ? 'Canceled'
                    : typeof payload.state === 'string'
                      ? payload.state
                      : typeof payload.status === 'string'
                        ? payload.status
                        : undefined;

              if (requestedState) {
                const targetState = findTargetWorkflowState(states, requestedState);
                const oldStateName = existingTask.workflowStateId
                  ? stateById.get(existingTask.workflowStateId)?.name ?? existingTask.status
                  : existingTask.status;

                const nextCompletedAt =
                  targetState.category === 'completed'
                    ? existingTask.completedAt ?? ev.occurredAt
                    : null;

                await tx
                  .update(tasks)
                  .set({
                    workflowStateId: targetState.id,
                    status: legacyStatusForState(targetState.name, targetState.category),
                    completedAt: nextCompletedAt,
                    ...(action === 'approve'
                      ? { approvalStatus: 'user_approved' }
                      : action === 'decline'
                        ? { approvalStatus: 'declined' }
                        : {}),
                    updatedAt: ev.occurredAt,
                  })
                  .where(eq(tasks.id, existingTask.id));

                await tx
                  .insert(taskActivity)
                  .values({
                    id: `act-${randomUUID().slice(0, 10)}`,
                    taskId: existingTask.id,
                    projectId,
                    field: 'state',
                    oldValue: oldStateName,
                    newValue: targetState.name,
                    actorType,
                    actorName,
                    sourceTool: ev.sourceTool,
                    sourceEventId: ev.id,
                    createdAt: ev.occurredAt,
                  })
                  .onConflictDoNothing();
              }
            }
          } else if (action === 'add_dependency') {
            const taskId = typeof payload.taskId === 'string' ? payload.taskId : null;
            const blockedByTaskId =
              typeof payload.blockedByTaskId === 'string' ? payload.blockedByTaskId : null;
            if (taskId && blockedByTaskId && taskId !== blockedByTaskId) {
              await tx
                .insert(taskDependencies)
                .values({ taskId, blockedByTaskId })
                .onConflictDoNothing();
            }
          }
        } else if (ev.type === 'commit') {
          const msg = String(payload.message ?? payload.content ?? '');
          const commitBranch = String(payload.branch ?? '').trim();
          const defaultBranch = (proj.defaultBranch || 'main').trim();
          const isDefaultBranch =
            commitBranch === defaultBranch ||
            (defaultBranch === 'main' && commitBranch === 'master');
          const commitRef = String(
            payload.commitSha ?? payload.sha ?? payload.ref ?? `commit:${ev.seq}`
          );

          const parsed = parseGitMagicWords(msg);
          const allIds = new Set([...parsed.closes, ...parsed.references, ...parsed.relates]);

          for (const identifier of allIds) {
            const [task] = await tx
              .select()
              .from(tasks)
              .where(
                and(eq(tasks.projectId, projectId), eq(tasks.identifier, identifier))
              )
              .limit(1);
            if (!task) continue;

            const relation = parsed.closes.has(identifier)
              ? 'closes'
              : parsed.references.has(identifier)
                ? 'references'
                : 'relates';

            await tx
              .insert(taskLinks)
              .values({
                id: `tlink-${randomUUID().slice(0, 10)}`,
                taskId: task.id,
                projectId,
                linkType: 'commit',
                targetRef: commitRef,
                relation,
                sourceEventId: ev.id,
                createdAt: ev.occurredAt,
              })
              .onConflictDoNothing();

            if (relation !== 'closes') {
              continue;
            }

            const currentState = task.workflowStateId
              ? stateById.get(task.workflowStateId)
              : undefined;
            const currentCat = currentState?.category ?? (task.status === 'done' ? 'completed' : 'unstarted');

            // Never move a completed task back out automatically
            if (currentCat === 'completed') {
              continue;
            }

            const targetState = isDefaultBranch
              ? findTargetWorkflowState(states, 'Done', 'completed')
              : findTargetWorkflowState(states, 'In Progress', 'started');

            if (targetState.id !== task.workflowStateId) {
              const oldStateName = currentState?.name ?? task.status;
              await tx
                .update(tasks)
                .set({
                  workflowStateId: targetState.id,
                  status: legacyStatusForState(targetState.name, targetState.category),
                  completedAt:
                    targetState.category === 'completed' ? ev.occurredAt : task.completedAt,
                  updatedAt: ev.occurredAt,
                })
                .where(eq(tasks.id, task.id));

              await tx
                .insert(taskActivity)
                .values({
                  id: `act-${randomUUID().slice(0, 10)}`,
                  taskId: task.id,
                  projectId,
                  field: 'state',
                  oldValue: oldStateName,
                  newValue: targetState.name,
                  actorType: 'automation',
                  actorName: `git:${commitBranch || 'commit'}`,
                  sourceTool: 'git',
                  sourceEventId: ev.id,
                  createdAt: ev.occurredAt,
                })
                .onConflictDoNothing();
            }
          }
        }
      }

      await tx
        .update(consumerOffsets)
        .set({
          lastSeq: maxSeqProcessed,
          lastError: null,
          updatedAt: new Date(),
        })
        .where(and(eq(consumerOffsets.consumer, 'board'), eq(consumerOffsets.projectId, projectId)));

      return {
        count: events.length,
        lastSeq: maxSeqProcessed,
        done: events.length < 500,
      };
    });

    totalProcessed += batchResult.count;
    lastSeq = batchResult.lastSeq;
    if (batchResult.done) break;
  }

  return { processed: totalProcessed, lastSeq };
}

const PRIORITY_RANK: Record<string, number> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
};

export async function findNextTask(projectId: string): Promise<{
  id: string;
  identifier: string;
  title: string;
  priority: string;
  status: string;
} | null> {
  const states = await db
    .select()
    .from(workflowStates)
    .where(eq(workflowStates.projectId, projectId));
  const stateById = new Map(states.map((s) => [s.id, s]));

  const projectTasks = await db
    .select()
    .from(tasks)
    .where(eq(tasks.projectId, projectId));

  if (projectTasks.length === 0) return null;

  const taskMap = new Map(projectTasks.map((t) => [t.id, t]));
  const isCompletedTask = (t: typeof projects.$inferSelect | typeof projectTasks[number]) => {
    const task = t as typeof projectTasks[number];
    const ws = task.workflowStateId ? stateById.get(task.workflowStateId) : undefined;
    return ws ? ws.category === 'completed' : task.status === 'done';
  };
  const isTerminalTask = (task: typeof projectTasks[number]) => {
    const ws = task.workflowStateId ? stateById.get(task.workflowStateId) : undefined;
    if (ws) return ws.category === 'completed' || ws.category === 'canceled';
    return task.status === 'done' || task.status === 'canceled';
  };

  const deps = await db
    .select()
    .from(taskDependencies)
    .where(
      sql`${taskDependencies.taskId} IN (SELECT id FROM tasks WHERE project_id = ${projectId})`
    );

  const blockersByTask = new Map<string, string[]>();
  const dependentsCountByTask = new Map<string, number>();

  for (const d of deps) {
    const list = blockersByTask.get(d.taskId) ?? [];
    list.push(d.blockedByTaskId);
    blockersByTask.set(d.taskId, list);
    dependentsCountByTask.set(
      d.blockedByTaskId,
      (dependentsCountByTask.get(d.blockedByTaskId) ?? 0) + 1
    );
  }

  const eligible = projectTasks.filter((t) => {
    if (isTerminalTask(t) || t.archivedAt) return false;
    const blockers = blockersByTask.get(t.id) ?? [];
    return blockers.every((bId) => {
      const blocker = taskMap.get(bId);
      return blocker ? isCompletedTask(blocker) : true;
    });
  });

  if (eligible.length === 0) return null;

  eligible.sort((a, b) => {
    const pa = PRIORITY_RANK[a.priority] ?? 2;
    const pb = PRIORITY_RANK[b.priority] ?? 2;
    if (pa !== pb) return pa - pb;

    const depCountA = dependentsCountByTask.get(a.id) ?? 0;
    const depCountB = dependentsCountByTask.get(b.id) ?? 0;
    if (depCountA !== depCountB) return depCountB - depCountA;

    const seqA = a.sequenceNumber ?? Number.MAX_SAFE_INTEGER;
    const seqB = b.sequenceNumber ?? Number.MAX_SAFE_INTEGER;
    if (seqA !== seqB) return seqA - seqB;

    return a.identifier.localeCompare(b.identifier);
  });

  const top = eligible[0];
  return {
    id: top.id,
    identifier: top.identifier,
    title: top.title,
    priority: top.priority,
    status: top.status,
  };
}
