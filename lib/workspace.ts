import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '@/db';
import {
  agentConnections,
  captureTokens,
  consumerOffsets,
  contextUpdates,
  devices,
  diagnosticLogs,
  memories,
  profiles,
  projects,
  redactionAudit,
  sessionEvents,
  sessionSummaries,
  taskActivity,
  tasks,
  workflowStates,
  type ConfirmedCheckpointData,
} from '@/db/schema';
import { findNextTask } from '@/lib/consumers/board';
import { drainAllConsumers } from '@/lib/consumers';
import { computeRepoIdentity, insertEvents } from '@/lib/events/bus';
import { hybridSearchMemories, type HybridSearchResultItem } from '@/lib/search/hybrid';

export type TaskPriority = 'urgent' | 'high' | 'medium' | 'low';
export type ContextUpdateKind = 'milestone' | 'task_update' | 'unfinished_work' | 'run_finished';

export class WorkspaceNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceNotFoundError';
  }
}

export class WorkspaceForbiddenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceForbiddenError';
  }
}

const CHECKPOINT_DISCLAIMER =
  'Only updates with a confirmed receipt checkpointId are guaranteed persisted in Neon Postgres.';
const AGENT_UPDATE_INSTRUCTIONS =
  'Use where_did_i_stop, search_memory, create_task, update_task, or save_context_update for milestones and state updates.';

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export async function getWorkspaceSnapshot(userId: string, selectedProjectId?: string) {
  const userProjects = await db
    .select()
    .from(projects)
    .where(eq(projects.userId, userId))
    .orderBy(desc(projects.updatedAt));

  for (const p of userProjects) {
    await drainAllConsumers(p.id).catch(() => undefined);
  }

  const refreshedProjects = await db
    .select()
    .from(projects)
    .where(eq(projects.userId, userId))
    .orderBy(desc(projects.updatedAt));

  const activeProject =
    (selectedProjectId
      ? refreshedProjects.find((p) => p.id === selectedProjectId)
      : undefined) ??
    refreshedProjects[0] ??
    null;

  const projectIds = refreshedProjects.map((p) => p.id);

  const [
    statesList,
    tasksList,
    activitiesList,
    memoriesList,
    summariesList,
    profilesList,
    recentEventsList,
    updatesList,
    redactionsList,
    offsetsList,
    maxSeqRows,
  ] =
    activeProject && projectIds.length > 0
      ? await Promise.all([
          db
            .select()
            .from(workflowStates)
            .where(eq(workflowStates.projectId, activeProject.id))
            .orderBy(workflowStates.position),
          db
            .select()
            .from(tasks)
            .where(and(eq(tasks.projectId, activeProject.id), isNull(tasks.archivedAt)))
            .orderBy(desc(tasks.updatedAt)),
          db
            .select()
            .from(taskActivity)
            .where(eq(taskActivity.projectId, activeProject.id))
            .orderBy(desc(taskActivity.createdAt))
            .limit(40),
          db
            .select()
            .from(memories)
            .where(and(eq(memories.projectId, activeProject.id), eq(memories.isForgotten, false)))
            .orderBy(desc(memories.occurredAt))
            .limit(50),
          db
            .select()
            .from(sessionSummaries)
            .where(inArray(sessionSummaries.projectId, projectIds))
            .orderBy(desc(sessionSummaries.updatedAt)),
          db
            .select()
            .from(profiles)
            .where(inArray(profiles.projectId, projectIds)),
          db
            .select({
              id: sessionEvents.id,
              seq: sessionEvents.seq,
              sessionId: sessionEvents.sessionId,
              sourceTool: sessionEvents.sourceTool,
              type: sessionEvents.type,
              modelName: sessionEvents.modelName,
              payload: sessionEvents.payload,
              occurredAt: sessionEvents.occurredAt,
            })
            .from(sessionEvents)
            .where(eq(sessionEvents.projectId, activeProject.id))
            .orderBy(desc(sessionEvents.seq))
            .limit(40),
          db
            .select()
            .from(contextUpdates)
            .where(eq(contextUpdates.projectId, activeProject.id))
            .orderBy(desc(contextUpdates.sequence))
            .limit(20),
          db
            .select({
              redactionType: redactionAudit.redactionType,
              count: sql<number>`COALESCE(SUM(${redactionAudit.count}), 0)::int`,
            })
            .from(redactionAudit)
            .where(eq(redactionAudit.projectId, activeProject.id))
            .groupBy(redactionAudit.redactionType),
          db
            .select()
            .from(consumerOffsets)
            .where(inArray(consumerOffsets.projectId, projectIds)),
          db
            .select({
              projectId: sessionEvents.projectId,
              maxSeq: sql<number>`COALESCE(MAX(${sessionEvents.seq}), 0)::bigint`,
            })
            .from(sessionEvents)
            .where(inArray(sessionEvents.projectId, projectIds))
            .groupBy(sessionEvents.projectId),
        ])
      : [[], [], [], [], [], [], [], [], [], [], []];

  const connections = await db
    .select({
      connectionId: agentConnections.connectionId,
      userId: agentConnections.userId,
      agentName: agentConnections.agentName,
      status: agentConnections.status,
      createdAt: agentConnections.createdAt,
      revokedAt: agentConnections.revokedAt,
    })
    .from(agentConnections)
    .where(eq(agentConnections.userId, userId))
    .orderBy(desc(agentConnections.createdAt));

  const devboxTokens = await db
    .select({
      id: captureTokens.id,
      connectionId: captureTokens.connectionId,
      tokenLast4: captureTokens.tokenLast4,
      scopes: captureTokens.scopes,
      deviceId: captureTokens.deviceId,
      createdAt: captureTokens.createdAt,
      lastUsedAt: captureTokens.lastUsedAt,
      revokedAt: captureTokens.revokedAt,
    })
    .from(captureTokens)
    .where(eq(captureTokens.userId, userId))
    .orderBy(desc(captureTokens.createdAt));

  const userDevices = await db
    .select()
    .from(devices)
    .where(eq(devices.userId, userId))
    .orderBy(desc(devices.lastSeenAt));

  const connIds = connections.map((c) => c.connectionId);
  const diagnostics =
    connIds.length > 0
      ? await db
          .select()
          .from(diagnosticLogs)
          .where(inArray(diagnosticLogs.connectionId, connIds))
          .orderBy(desc(diagnosticLogs.timestamp))
          .limit(30)
      : [];

  const summaryByProject = new Map<string, string>();
  for (const s of summariesList) {
    if (!summaryByProject.has(s.projectId)) {
      summaryByProject.set(s.projectId, s.summary);
    }
  }

  const maxSeqByProj = new Map(maxSeqRows.map((r) => [r.projectId, Number(r.maxSeq)]));

  const projectCards = refreshedProjects.map((p) => {
    const pOffsets = offsetsList.filter((o) => o.projectId === p.id);
    const maxSeq = maxSeqByProj.get(p.id) ?? 0;
    const lag = pOffsets.reduce(
      (maxLag, o) => Math.max(maxLag, Math.max(0, maxSeq - Number(o.lastSeq))),
      0
    );
    return {
      ...p,
      whereYouStopped: summaryByProject.get(p.id) ?? p.summary,
      maxSeq,
      pipelineLag: lag,
    };
  });

  const activeProfile =
    activeProject ? profilesList.find((pr) => pr.projectId === activeProject.id) ?? null : null;
  const nextTask = activeProject ? await findNextTask(activeProject.id) : null;

  return {
    projects: projectCards,
    activeProject: activeProject
      ? {
          ...activeProject,
          whereYouStopped: summaryByProject.get(activeProject.id) ?? activeProject.summary,
          nextTask,
        }
      : null,
    workflowStates: statesList,
    tasks: tasksList,
    taskActivity: activitiesList,
    memories: memoriesList.map((m) => ({
      id: m.id,
      kind: m.kind,
      text: m.text,
      version: m.version,
      parentMemoryId: m.parentMemoryId,
      rootMemoryId: m.rootMemoryId,
      isLatest: m.isLatest,
      isStatic: m.isStatic,
      sourceCount: m.sourceCount,
      needsReview: m.needsReview,
      forgetReason: m.forgetReason,
      occurredAt: m.occurredAt,
    })),
    profile: activeProfile,
    recentEvents: recentEventsList,
    recentUpdates: updatesList,
    redactionAudit: redactionsList,
    connections,
    captureTokens: devboxTokens,
    devices: userDevices,
    diagnostics,
    checkpointDisclaimer: CHECKPOINT_DISCLAIMER,
  };
}

export async function resolveProjectForUser(userId: string, projectHint?: string) {
  const userProjects = await db
    .select()
    .from(projects)
    .where(eq(projects.userId, userId))
    .orderBy(desc(projects.updatedAt));

  if (projectHint) {
    const exact = userProjects.find((p) => p.id === projectHint);
    if (exact) return exact;

    const byName = userProjects.find(
      (p) => p.name.toLowerCase() === projectHint.trim().toLowerCase()
    );
    if (byName) return byName;

    const byRemote = computeRepoIdentity(projectHint, projectHint);
    const byIdentity = userProjects.find((p) => p.repoIdentity === byRemote);
    if (byIdentity) return byIdentity;

    // Also allow foreign-user project lookup to throw Forbidden cleanly
    const [otherUser] = await db
      .select({ id: projects.id, userId: projects.userId })
      .from(projects)
      .where(eq(projects.id, projectHint))
      .limit(1);
    if (otherUser && otherUser.userId !== userId) {
      throw new WorkspaceForbiddenError('Access denied to requested project');
    }

    throw new WorkspaceNotFoundError(`Project ${projectHint} not found`);
  }

  if (userProjects.length === 0) {
    return null;
  }
  return userProjects[0];
}

export async function createTaskViaBus(
  userId: string,
  input: {
    projectId: string;
    title: string;
    description?: string;
    priority?: TaskPriority;
    initialNote?: string;
    state?: string;
    actorType?: 'human' | 'ai';
    actorName?: string;
    sourceTool?: 'mcp' | 'dashboard' | 'antigravity' | 'codex' | 'claude_code' | 'cursor';
    identifier?: string;
  }
) {
  const proj = await resolveProjectForUser(userId, input.projectId);
  if (!proj) {
    throw new WorkspaceNotFoundError('Project not found');
  }

  const taskId = `task-${randomUUID().slice(0, 10)}`;
  await insertEvents({
    userId,
    projectId: proj.id,
    events: [
      {
        sessionId: `${input.sourceTool ?? 'dashboard'}-${randomUUID().slice(0, 8)}`,
        sourceTool: input.sourceTool ?? 'dashboard',
        type: 'task_change',
        idempotencyKey: `task-create-${taskId}`,
        occurredAt: new Date().toISOString(),
        payload: {
          action: 'create',
          taskId,
          title: input.title.trim(),
          description: input.description ?? null,
          priority: input.priority ?? 'medium',
          initialNote: input.initialNote ?? null,
          state: input.state,
          identifier: input.identifier,
          actorType: input.actorType ?? (input.sourceTool === 'dashboard' ? 'human' : 'ai'),
          actorName: input.actorName,
        },
      },
    ],
  });

  await drainAllConsumers(proj.id);

  const [created] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  if (!created) {
    throw new Error('Failed to create task via board consumer');
  }
  return created;
}

export async function updateTaskStateViaBus(
  userId: string,
  input: {
    taskId?: string;
    identifier?: string;
    projectId?: string;
    action?: 'update_state' | 'approve' | 'decline';
    state?: string;
    actorType?: 'human' | 'ai';
    actorName?: string;
    sourceTool?: 'mcp' | 'dashboard';
  }
) {
  let targetTask;
  if (input.taskId) {
    [targetTask] = await db
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, input.taskId), eq(tasks.userId, userId)))
      .limit(1);
  } else if (input.identifier) {
    const cleanId = input.identifier.trim().toUpperCase();
    const whereClause = input.projectId
      ? and(eq(tasks.userId, userId), eq(tasks.projectId, input.projectId), eq(tasks.identifier, cleanId))
      : and(eq(tasks.userId, userId), eq(tasks.identifier, cleanId));
    [targetTask] = await db.select().from(tasks).where(whereClause).limit(1);
  }

  if (!targetTask) {
    throw new WorkspaceNotFoundError('Task not found');
  }

  await insertEvents({
    userId,
    projectId: targetTask.projectId,
    events: [
      {
        sessionId: `${input.sourceTool ?? 'mcp'}-board`,
        sourceTool: input.sourceTool ?? 'mcp',
        type: 'task_change',
        idempotencyKey: `task-upd-${randomUUID()}`,
        occurredAt: new Date().toISOString(),
        payload: {
          action: input.action ?? 'update_state',
          taskId: targetTask.id,
          identifier: targetTask.identifier,
          state: input.state,
          actorType: input.actorType ?? (input.sourceTool === 'dashboard' ? 'human' : 'ai'),
          actorName: input.actorName,
        },
      },
    ],
  });

  await drainAllConsumers(targetTask.projectId);

  const [updated] = await db
    .select()
    .from(tasks)
    .where(eq(tasks.id, targetTask.id))
    .limit(1);

  return updated!;
}

export async function createProjectForUser(
  userId: string,
  input: { name: string; repoUrl?: string; defaultBranch?: string }
) {
  const res = await insertEvents({
    userId,
    projectName: input.name,
    repoUrl: input.repoUrl ?? null,
    defaultBranch: input.defaultBranch ?? 'main',
    events: [],
  });
  return res.project;
}

export async function whereDidIStopForAgent(input: {
  userId: string;
  project?: string;
}) {
  const proj = await resolveProjectForUser(input.userId, input.project);
  if (!proj) {
    return {
      project: null,
      whereYouStopped:
        'No projects recorded yet. Connect the collector on your devbox or create a project first.',
      openTasks: [],
      nextTask: null,
      profile: { static: [], dynamic: [] },
    };
  }

  await drainAllConsumers(proj.id);

  const [latestSummary] = await db
    .select()
    .from(sessionSummaries)
    .where(eq(sessionSummaries.projectId, proj.id))
    .orderBy(desc(sessionSummaries.updatedAt))
    .limit(1);

  const [prof] = await db
    .select()
    .from(profiles)
    .where(eq(profiles.projectId, proj.id))
    .limit(1);

  const openTasksList = await db
    .select({
      id: tasks.id,
      identifier: tasks.identifier,
      title: tasks.title,
      status: tasks.status,
      priority: tasks.priority,
      stateName: workflowStates.name,
      category: workflowStates.category,
    })
    .from(tasks)
    .leftJoin(workflowStates, eq(workflowStates.id, tasks.workflowStateId))
    .where(and(eq(tasks.projectId, proj.id), isNull(tasks.archivedAt)))
    .orderBy(desc(tasks.updatedAt))
    .limit(20);

  const nextTask = await findNextTask(proj.id);

  return {
    project: {
      id: proj.id,
      name: proj.name,
      repoUrl: proj.repoUrl,
      defaultBranch: proj.defaultBranch,
    },
    whereYouStopped: latestSummary?.summary ?? proj.summary,
    parallelSessions: latestSummary?.parallelSessions ?? [],
    openTasks: openTasksList.filter((t) => t.status !== 'done' && t.status !== 'canceled'),
    allTasks: openTasksList,
    nextTask,
    profile: {
      static: prof?.static ?? [],
      dynamic: prof?.dynamic ?? [],
    },
  };
}

export async function buildSessionStartContext(input: {
  userId: string;
  project?: string;
  workspacePath?: string;
}): Promise<{
  found: boolean;
  contextText: string;
  projectId?: string;
}> {
  const userProjects = await db
    .select()
    .from(projects)
    .where(eq(projects.userId, input.userId))
    .orderBy(desc(projects.updatedAt));

  if (userProjects.length === 0) {
    return {
      found: false,
      contextText: '',
    };
  }

  let matched = userProjects[0];
  if (input.project) {
    const byExact =
      userProjects.find((p) => p.id === input.project) ??
      userProjects.find((p) => p.name.toLowerCase() === input.project!.toLowerCase());
    if (byExact) matched = byExact;
  } else if (input.workspacePath) {
    const base = input.workspacePath.split('/').filter(Boolean).pop()?.toLowerCase();
    if (base) {
      const byBase = userProjects.find((p) => p.name.toLowerCase().includes(base));
      if (byBase) matched = byBase;
    }
  }

  const info = await whereDidIStopForAgent({
    userId: input.userId,
    project: matched.id,
  });

  const lines: string[] = [
    '<agent-memory-context>',
    `Project: ${info.project?.name ?? matched.name} (${matched.id})`,
    `Where you stopped: ${info.whereYouStopped}`,
  ];

  if (info.nextTask) {
    lines.push(
      `Next recommended task: ${info.nextTask.identifier} [${info.nextTask.priority}] ${info.nextTask.title}`
    );
  }

  const startedOrOpen = info.openTasks.slice(0, 5);
  if (startedOrOpen.length > 0) {
    lines.push('Open tasks:');
    for (const t of startedOrOpen) {
      lines.push(`- ${t.identifier} (${t.stateName ?? t.status}, ${t.priority}): ${t.title}`);
    }
  }

  const profileLines = [...info.profile.static, ...info.profile.dynamic].slice(0, 10);
  if (profileLines.length > 0) {
    lines.push('Project profile:');
    for (const pl of profileLines) {
      lines.push(`- ${pl.slice(0, 260)}`);
    }
  }

  lines.push('</agent-memory-context>');

  let body = lines.join('\n');
  if (body.length > 6000) {
    body = `${body.slice(0, 5975)}\n</agent-memory-context>`;
  }

  return {
    found: true,
    projectId: matched.id,
    contextText: body,
  };
}

export async function retrieveContextForAgent(input: {
  userId: string;
  projectId?: string;
  taskId?: string;
  query?: string;
}) {
  const proj = await resolveProjectForUser(input.userId, input.projectId);
  if (!proj) {
    throw new WorkspaceNotFoundError('No projects found for user');
  }

  await drainAllConsumers(proj.id);

  let projectTasks = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.projectId, proj.id), isNull(tasks.archivedAt)))
    .orderBy(tasks.createdAt);

  if (input.taskId) {
    projectTasks = projectTasks.filter((t) => t.id === input.taskId);
  } else if (input.query && input.query.trim().length > 0) {
    const q = input.query.toLowerCase();
    const filtered = projectTasks.filter(
      (t) =>
        t.title.toLowerCase().includes(q) ||
        t.identifier.toLowerCase().includes(q) ||
        t.contextNotes.some((n) => n.toLowerCase().includes(q)) ||
        t.unfinishedNotes.some((n) => n.toLowerCase().includes(q))
    );
    if (filtered.length > 0) {
      projectTasks = filtered;
    }
  }

  const [latestSummary] = await db
    .select()
    .from(sessionSummaries)
    .where(eq(sessionSummaries.projectId, proj.id))
    .orderBy(desc(sessionSummaries.updatedAt))
    .limit(1);

  const nextTask = await findNextTask(proj.id);

  return {
    project: {
      id: proj.id,
      name: proj.name,
      summary: proj.summary,
    },
    whereYouStopped: latestSummary?.summary ?? proj.summary,
    nextTask,
    tasks: projectTasks.map((t) => ({
      id: t.id,
      identifier: t.identifier,
      title: t.title,
      status: t.status,
      priority: t.priority,
      contextNotes: t.contextNotes,
      unfinishedNotes: t.unfinishedNotes,
      updatedAt: t.updatedAt.toISOString(),
    })),
    lastConfirmedCheckpoint: proj.lastConfirmedCheckpoint
      ? {
          ...proj.lastConfirmedCheckpoint,
          disclaimer: CHECKPOINT_DISCLAIMER,
        }
      : {
          checkpointId: null,
          disclaimer: CHECKPOINT_DISCLAIMER,
        },
    agentInstructions: AGENT_UPDATE_INSTRUCTIONS,
  };
}

export async function searchMemoryForAgent(input: {
  userId: string;
  query: string;
  project?: string;
  limit?: number;
  minSimilarity?: number;
}): Promise<{
  query: string;
  results: HybridSearchResultItem[];
}> {
  const userProjects = await db
    .select()
    .from(projects)
    .where(eq(projects.userId, input.userId));

  let projectId: string | undefined;
  if (input.project) {
    const resolved = await resolveProjectForUser(input.userId, input.project);
    projectId = resolved?.id;
  }

  for (const p of projectId ? [{ id: projectId }] : userProjects) {
    await drainAllConsumers(p.id).catch(() => undefined);
  }

  const results = await hybridSearchMemories({
    userId: input.userId,
    projectId,
    query: input.query,
    limit: input.limit ?? 15,
    minSimilarity: input.minSimilarity ?? 0,
  });

  return {
    query: input.query,
    results,
  };
}

export async function listProjectsStatusForAgent(userId: string) {
  const userProjects = await db
    .select()
    .from(projects)
    .where(eq(projects.userId, userId))
    .orderBy(desc(projects.updatedAt));

  for (const p of userProjects) {
    await drainAllConsumers(p.id).catch(() => undefined);
  }

  const refreshed = await db
    .select()
    .from(projects)
    .where(eq(projects.userId, userId))
    .orderBy(desc(projects.updatedAt));

  const out = [];
  for (const p of refreshed) {
    const [latestSum] = await db
      .select()
      .from(sessionSummaries)
      .where(eq(sessionSummaries.projectId, p.id))
      .orderBy(desc(sessionSummaries.updatedAt))
      .limit(1);
    const nextTask = await findNextTask(p.id);
    out.push({
      id: p.id,
      name: p.name,
      repoUrl: p.repoUrl,
      whereYouStopped: latestSum?.summary ?? p.summary,
      nextTask,
      updatedAt: p.updatedAt.toISOString(),
    });
  }

  return out;
}

export async function saveContextUpdateForAgent(input: {
  userId: string;
  updateId: string;
  projectId: string;
  taskId?: string;
  kind: ContextUpdateKind;
  summary: string;
  details?: string;
  unfinishedNotes?: string;
  suggestedTaskStatus?: 'todo' | 'in_progress' | 'done' | 'blocked';
}) {
  const result = await db.transaction(async (tx) => {
    const [project] = await tx
      .select()
      .from(projects)
      .where(eq(projects.id, input.projectId))
      .for('update');

    if (!project) {
      throw new WorkspaceNotFoundError(`Project ${input.projectId} not found`);
    }
    if (project.userId !== input.userId) {
      throw new WorkspaceForbiddenError('Access denied to target project');
    }

    const [existing] = await tx
      .select()
      .from(contextUpdates)
      .where(
        and(
          eq(contextUpdates.userId, input.userId),
          eq(contextUpdates.updateId, input.updateId)
        )
      )
      .limit(1);

    if (existing) {
      return {
        status: 'confirmed' as const,
        deduplicated: true,
        updateId: existing.updateId,
        projectId: existing.projectId,
        checkpointId: existing.checkpointId,
        sequence: existing.sequence,
        savedAt: existing.savedAt.toISOString(),
        message: 'Update was already committed; returning prior confirmed receipt without duplicating.',
      };
    }

    let targetTask;
    if (input.taskId) {
      const [foundTask] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, project.id)))
        .limit(1);
      if (!foundTask) {
        throw new WorkspaceNotFoundError(`Task ${input.taskId} not found in project ${project.id}`);
      }
      targetTask = foundTask;
    }

    const sequence = project.nextCheckpointSeq;
    const checkpointId = `CHK-${String(sequence).padStart(2, '0')}`;
    const now = new Date();

    const [inserted] = await tx
      .insert(contextUpdates)
      .values({
        updateId: input.updateId,
        userId: input.userId,
        projectId: project.id,
        taskId: input.taskId ?? null,
        kind: input.kind,
        summary: input.summary,
        details: input.details ?? null,
        unfinishedNotes: input.unfinishedNotes ?? null,
        suggestedTaskStatus: input.suggestedTaskStatus ?? null,
        outcome: 'committed',
        checkpointId,
        sequence,
        savedAt: now,
      })
      .returning();

    const checkpoint: ConfirmedCheckpointData = {
      checkpointId,
      sequence,
      updateId: input.updateId,
      kind: input.kind,
      summary: input.summary,
      confirmedAt: now.toISOString(),
      taskId: input.taskId,
    };

    await tx
      .update(projects)
      .set({
        nextCheckpointSeq: sequence + 1,
        lastConfirmedCheckpoint: checkpoint,
        updatedAt: now,
      })
      .where(eq(projects.id, project.id));

    if (targetTask) {
      const nextNotes = [...targetTask.contextNotes];
      nextNotes.push(
        input.details
          ? `[${input.kind}] ${input.summary} — ${input.details}`
          : `[${input.kind}] ${input.summary}`
      );
      const nextUnfinished = [...targetTask.unfinishedNotes];
      if (input.unfinishedNotes) {
        nextUnfinished.push(input.unfinishedNotes);
      }

      await tx
        .update(tasks)
        .set({
          contextNotes: nextNotes,
          unfinishedNotes: nextUnfinished,
          updatedAt: now,
        })
        .where(eq(tasks.id, targetTask.id));
    }

    return {
      status: 'confirmed' as const,
      deduplicated: false,
      updateId: inserted.updateId,
      projectId: project.id,
      checkpointId,
      sequence,
      savedAt: inserted.savedAt.toISOString(),
      message: 'Context update persisted to Neon Postgres and confirmed.',
    };
  });

  if (!result.deduplicated) {
    await insertEvents({
      userId: input.userId,
      projectId: input.projectId,
      events: [
        {
          sessionId: 'mcp-manual',
          sourceTool: 'mcp',
          type: 'assistant_final',
          idempotencyKey: `ctx-upd-${input.updateId}`,
          occurredAt: result.savedAt,
          payload: {
            content: `[${input.kind}] ${input.summary}${input.details ? ` — ${input.details}` : ''}${input.unfinishedNotes ? ` Next: ${input.unfinishedNotes}` : ''}`,
          },
        },
        ...(input.taskId && input.suggestedTaskStatus
          ? [
              {
                sessionId: 'mcp-manual',
                sourceTool: 'mcp' as const,
                type: 'task_change' as const,
                idempotencyKey: `ctx-upd-task-${input.updateId}`,
                occurredAt: result.savedAt,
                payload: {
                  action: 'update_state',
                  taskId: input.taskId,
                  state: input.suggestedTaskStatus,
                  actorType: 'ai',
                },
              },
            ]
          : []),
      ],
    }).catch(() => undefined);

    await drainAllConsumers(input.projectId).catch(() => undefined);
  }

  return result;
}

export async function checkUpdateStatusForAgent(input: {
  userId: string;
  updateId: string;
}) {
  const [record] = await db
    .select()
    .from(contextUpdates)
    .where(
      and(
        eq(contextUpdates.userId, input.userId),
        eq(contextUpdates.updateId, input.updateId)
      )
    )
    .limit(1);

  if (!record) {
    return {
      updateId: input.updateId,
      status: 'absent' as const,
      message: 'No committed update found for this updateId.',
    };
  }

  return {
    updateId: record.updateId,
    status: 'committed' as const,
    checkpointId: record.checkpointId,
    sequence: record.sequence,
    savedAt: record.savedAt.toISOString(),
    message: 'Update was committed in Neon Postgres.',
  };
}

export async function ensureOAuthConnectionActive(userId: string, clientId: string) {
  const stableId = `conn-${hashToken(`${userId}:${clientId}`).slice(0, 10)}`;

  const [existing] = await db
    .select()
    .from(agentConnections)
    .where(eq(agentConnections.connectionId, stableId))
    .limit(1);

  if (existing) {
    return {
      connectionId: existing.connectionId,
      allowed: existing.status === 'active',
    };
  }

  await db
    .insert(agentConnections)
    .values({
      connectionId: stableId,
      userId,
      agentName: `MCP OAuth (${clientId.slice(0, 16)})`,
      tokenHash: 'clerk-oauth-verified',
      status: 'active',
    })
    .onConflictDoNothing();

  return {
    connectionId: stableId,
    allowed: true,
  };
}

export async function authorizeAgentConnection(userId: string, agentName: string) {
  const connectionId = `conn-${randomUUID().slice(0, 8)}`;
  const rawSecret = randomBytes(32).toString('base64url');

  const [record] = await db
    .insert(agentConnections)
    .values({
      connectionId,
      userId,
      agentName: agentName.trim() || 'coding-agent',
      tokenHash: hashToken(rawSecret),
      status: 'active',
    })
    .returning({
      connectionId: agentConnections.connectionId,
      userId: agentConnections.userId,
      agentName: agentConnections.agentName,
      status: agentConnections.status,
      createdAt: agentConnections.createdAt,
      revokedAt: agentConnections.revokedAt,
    });

  return {
    connection: record,
    internalSessionToken: rawSecret,
  };
}

export async function revokeAgentConnection(userId: string, connectionId: string) {
  const now = new Date();
  const [updated] = await db
    .update(agentConnections)
    .set({ status: 'revoked', revokedAt: now })
    .where(and(eq(agentConnections.connectionId, connectionId), eq(agentConnections.userId, userId)))
    .returning({
      connectionId: agentConnections.connectionId,
      userId: agentConnections.userId,
      agentName: agentConnections.agentName,
      status: agentConnections.status,
      createdAt: agentConnections.createdAt,
      revokedAt: agentConnections.revokedAt,
    });

  if (!updated) {
    throw new WorkspaceNotFoundError('Connection not found');
  }

  await db
    .update(captureTokens)
    .set({ revokedAt: now })
    .where(
      and(eq(captureTokens.connectionId, connectionId), eq(captureTokens.userId, userId))
    );

  return updated;
}

export async function exportProjectNdjson(userId: string, projectId: string): Promise<string> {
  const proj = await resolveProjectForUser(userId, projectId);
  if (!proj) throw new WorkspaceNotFoundError('Project not found');

  const [evs, mems, tsks, sums] = await Promise.all([
    db.select().from(sessionEvents).where(eq(sessionEvents.projectId, proj.id)),
    db.select().from(memories).where(eq(memories.projectId, proj.id)),
    db.select().from(tasks).where(eq(tasks.projectId, proj.id)),
    db.select().from(sessionSummaries).where(eq(sessionSummaries.projectId, proj.id)),
  ]);

  const lines: string[] = [
    JSON.stringify({ recordType: 'project', project: proj }),
    ...tsks.map((t) => JSON.stringify({ recordType: 'task', task: t })),
    ...mems.map((m) =>
      JSON.stringify({
        recordType: 'memory',
        memory: { ...m, embedding: undefined },
      })
    ),
    ...sums.map((s) => JSON.stringify({ recordType: 'summary', summary: s })),
    ...evs.map((e) => JSON.stringify({ recordType: 'event', event: e })),
  ];

  return lines.join('\n') + '\n';
}

export async function deleteProjectData(userId: string, projectId: string) {
  const proj = await resolveProjectForUser(userId, projectId);
  if (!proj) throw new WorkspaceNotFoundError('Project not found');

  return db.transaction(async (tx) => {
    await tx.delete(projects).where(and(eq(projects.id, proj.id), eq(projects.userId, userId)));
    return { deleted: true, projectId: proj.id };
  });
}

export async function getPipelineStatus(userId?: string | null) {
  const projectRows = userId
    ? await db.select().from(projects).where(eq(projects.userId, userId))
    : await db.select().from(projects).orderBy(desc(projects.updatedAt)).limit(50);

  if (projectRows.length === 0) {
    return { projects: [] };
  }

  const pIds = projectRows.map((p) => p.id);
  const [offsets, maxRows] = await Promise.all([
    db.select().from(consumerOffsets).where(inArray(consumerOffsets.projectId, pIds)),
    db
      .select({
        projectId: sessionEvents.projectId,
        maxSeq: sql<number>`COALESCE(MAX(${sessionEvents.seq}), 0)::bigint`,
      })
      .from(sessionEvents)
      .where(inArray(sessionEvents.projectId, pIds))
      .groupBy(sessionEvents.projectId),
  ]);

  const maxMap = new Map(maxRows.map((r) => [r.projectId, Number(r.maxSeq)]));

  return {
    projects: projectRows.map((p) => {
      const maxSeq = maxMap.get(p.id) ?? 0;
      const projOffsets = offsets.filter((o) => o.projectId === p.id);
      const consumerMap: Record<string, { lastSeq: number; lag: number; lastError: string | null }> = {};
      let maxLag = 0;
      let lastError: string | null = null;

      for (const name of ['board', 'memory', 'summary']) {
        const o = projOffsets.find((row) => row.consumer === name);
        const lastSeq = Number(o?.lastSeq ?? 0);
        const lag = Math.max(0, maxSeq - lastSeq);
        maxLag = Math.max(maxLag, lag);
        if (o?.lastError) lastError = o.lastError;
        consumerMap[name] = { lastSeq, lag, lastError: o?.lastError ?? null };
      }

      return {
        projectId: p.id,
        name: p.name,
        maxSeq,
        lag: maxLag,
        lastError,
        consumers: consumerMap,
      };
    }),
  };
}
