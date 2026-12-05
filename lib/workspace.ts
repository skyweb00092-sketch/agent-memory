import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { db } from '@/db';
import {
  agentConnections,
  contextUpdates,
  diagnosticLogs,
  projects,
  tasks,
  type ConfirmedCheckpointData,
} from '@/db/schema';

export type ContextUpdateKind =
  | 'milestone'
  | 'task_update'
  | 'unfinished_work'
  | 'run_finished';

export type TaskStatus = 'todo' | 'in_progress' | 'done' | 'blocked';
export type TaskPriority = 'urgent' | 'high' | 'medium' | 'low';

export const CHECKPOINT_DISCLAIMER =
  'Reflects only updates confirmed saved by Neon Postgres. Does not guarantee or claim to contain unsent client work.';

export const AGENT_UPDATE_INSTRUCTIONS = [
  'Send context updates via `save_context_update` with a stable `updateId` after each completed task or milestone, and whenever important decisions or unfinished work should be preserved.',
  'When your run finishes, send a final `save_context_update` with `kind: "run_finished"` (clients vary in automatic finish enforcement).',
  'Treat an update as saved ONLY after receiving a confirmed response. On an uncertain save, call `check_update_status` first before retrying once with the same `updateId`.',
].join(' ');

function hashToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export class WorkspaceNotFoundError extends Error {
  readonly code = 'NOT_FOUND';
}

export class WorkspaceForbiddenError extends Error {
  readonly code = 'FORBIDDEN';
}

export async function ensureDefaultWorkspaceForUser(userId: string) {
  const existing = await db
    .select()
    .from(projects)
    .where(eq(projects.userId, userId))
    .limit(1);

  if (existing.length > 0) {
    return existing[0];
  }

  const projectId = `proj-${randomUUID().slice(0, 8)}`;

  return db.transaction(async (tx) => {
    const again = await tx
      .select()
      .from(projects)
      .where(eq(projects.userId, userId))
      .limit(1);
    if (again.length > 0) {
      return again[0];
    }

    const now = new Date();
    const initialUpdateId = `upd-init-${projectId}`;
    const initialCheckpoint: ConfirmedCheckpointData = {
      checkpointId: 'CHK-01',
      sequence: 1,
      updateId: initialUpdateId,
      kind: 'milestone',
      summary:
        'Deployed Agent Memory (Krepling UI + Neon Postgres + Clerk Auth + OAuth /mcp endpoint) to Vercel.',
      confirmedAt: now.toISOString(),
    };

    const [createdProject] = await tx
      .insert(projects)
      .values({
        id: projectId,
        userId,
        name: 'Agent Memory Core',
        summary:
          'Shared MCP memory layer and task workspace backed by Neon Postgres, Clerk OAuth 2.1, and Krepling-styled Next.js UI.',
        lastConfirmedCheckpoint: initialCheckpoint,
        nextCheckpointSeq: 2,
      })
      .returning();

    const task1Id = `task-${randomUUID().slice(0, 8)}`;
    await tx.insert(tasks).values([
      {
        id: task1Id,
        projectId,
        userId,
        identifier: 'MEM-1',
        title: 'Provision Neon Postgres schema and pooled runtime connection',
        status: 'done',
        priority: 'high',
        contextNotes: [
          'Provisioned Neon production branch with projects, tasks, context_updates (UNIQUE(user_id, update_id)), agent_connections, and diagnostic_logs.',
        ],
        unfinishedNotes: [],
        approvalStatus: 'user_approved',
      },
      {
        id: `task-${randomUUID().slice(0, 8)}`,
        projectId,
        userId,
        identifier: 'MEM-2',
        title: 'Deploy Krepling-styled Next.js UI + Clerk Auth to Vercel',
        status: 'done',
        priority: 'high',
        contextNotes: [
          'Live on Vercel with Clerk proxy.ts middleware and @vercel/functions pool attachment.',
        ],
        unfinishedNotes: [],
        approvalStatus: 'user_approved',
      },
      {
        id: `task-${randomUUID().slice(0, 8)}`,
        projectId,
        userId,
        identifier: 'MEM-3',
        title: 'Verify external MCP client connection via Clerk OAuth 2.1 (/mcp)',
        status: 'in_progress',
        priority: 'high',
        contextNotes: [
          'Hosted /mcp endpoint + RFC 9728 / RFC 8414 discovery routes are deployed.',
        ],
        unfinishedNotes: [
          'Add https://agent-memory-jade.vercel.app/mcp in Clerk Dashboard -> Agents -> MCP servers, then test from a fresh chat.',
        ],
        approvalStatus: 'user_approved',
      },
      {
        id: `task-${randomUUID().slice(0, 8)}`,
        projectId,
        userId,
        identifier: 'MEM-4',
        title: 'Add Neon pgvector semantic retrieval and automatic project routing',
        status: 'todo',
        priority: 'medium',
        contextNotes: [
          'Next MVP phase: embeddings + LLM classification for brief routing, categories, conflict review, and 7-day temporary data retention.',
        ],
        unfinishedNotes: [],
        approvalStatus: 'user_approved',
      },
    ]);

    await tx.insert(contextUpdates).values({
      updateId: initialUpdateId,
      userId,
      projectId,
      taskId: task1Id,
      kind: 'milestone',
      summary: initialCheckpoint.summary,
      details:
        'Verified Neon health check, Clerk auth enforcement, Krepling UI, and atomic checkpoint ledger.',
      outcome: 'committed',
      checkpointId: 'CHK-01',
      sequence: 1,
      savedAt: now,
    });

    return createdProject;
  });
}

export async function getWorkspaceSnapshot(userId: string) {
  await ensureDefaultWorkspaceForUser(userId);

  const userProjects = await db
    .select()
    .from(projects)
    .where(eq(projects.userId, userId))
    .orderBy(projects.createdAt);

  const activeProject = userProjects[0];

  const userTasks = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.userId, userId), eq(tasks.projectId, activeProject.id)))
    .orderBy(tasks.createdAt);

  const recentUpdates = await db
    .select()
    .from(contextUpdates)
    .where(and(eq(contextUpdates.userId, userId), eq(contextUpdates.projectId, activeProject.id)))
    .orderBy(desc(contextUpdates.sequence))
    .limit(20);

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

  const connIds = connections.map((c) => c.connectionId);
  const diagnostics =
    connIds.length > 0
      ? await db
          .select()
          .from(diagnosticLogs)
          .where(inArray(diagnosticLogs.connectionId, connIds))
          .orderBy(desc(diagnosticLogs.timestamp))
          .limit(20)
      : [];

  return {
    projects: userProjects,
    activeProject,
    tasks: userTasks,
    recentUpdates,
    connections,
    diagnostics,
    checkpointDisclaimer: CHECKPOINT_DISCLAIMER,
  };
}

export async function createTaskForUser(
  userId: string,
  input: {
    projectId: string;
    title: string;
    priority?: TaskPriority;
    initialNote?: string;
    approvalStatus?: 'user_approved' | 'pending_approval';
  }
) {
  return db.transaction(async (tx) => {
    const [proj] = await tx
      .select()
      .from(projects)
      .where(and(eq(projects.id, input.projectId), eq(projects.userId, userId)))
      .limit(1);

    if (!proj) {
      throw new WorkspaceNotFoundError('Project not found');
    }

    const existingTasks = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.projectId, proj.id));

    const nextNum = existingTasks.length + 1;
    const [created] = await tx
      .insert(tasks)
      .values({
        id: `task-${randomUUID().slice(0, 8)}`,
        projectId: proj.id,
        userId,
        identifier: `MEM-${nextNum}`,
        title: input.title.trim(),
        status: 'todo',
        priority: input.priority ?? 'medium',
        contextNotes: input.initialNote?.trim() ? [input.initialNote.trim()] : [],
        unfinishedNotes: [],
        approvalStatus: input.approvalStatus ?? 'user_approved',
      })
      .returning();

    return created;
  });
}

export async function approveTaskForUser(userId: string, taskId: string) {
  const [updated] = await db
    .update(tasks)
    .set({ approvalStatus: 'user_approved', updatedAt: new Date() })
    .where(and(eq(tasks.id, taskId), eq(tasks.userId, userId)))
    .returning();

  if (!updated) {
    throw new WorkspaceNotFoundError('Task not found');
  }
  return updated;
}

export async function ensureOAuthConnectionActive(userId: string, clientId: string) {
  await ensureDefaultWorkspaceForUser(userId);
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

export async function updateTaskStatusForUser(
  userId: string,
  taskId: string,
  status: TaskStatus
) {
  const [updated] = await db
    .update(tasks)
    .set({ status, updatedAt: new Date() })
    .where(and(eq(tasks.id, taskId), eq(tasks.userId, userId)))
    .returning();

  if (!updated) {
    throw new WorkspaceNotFoundError('Task not found');
  }
  return updated;
}

export async function authorizeAgentConnection(userId: string, agentName: string) {
  await ensureDefaultWorkspaceForUser(userId);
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
    /** Internal token bound directly to an automated transport; never displayed for user copy-paste. */
    internalSessionToken: rawSecret,
  };
}

export async function revokeAgentConnection(userId: string, connectionId: string) {
  const [updated] = await db
    .update(agentConnections)
    .set({ status: 'revoked', revokedAt: new Date() })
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
  return updated;
}

export async function authenticateAgentHeader(
  authHeader: string | undefined
): Promise<
  | { ok: true; userId: string; connectionId: string; agentName: string }
  | { ok: false; reason: 'unauthorized' | 'revoked'; connectionId?: string }
> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return { ok: false, reason: 'unauthorized' };
  }
  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    return { ok: false, reason: 'unauthorized' };
  }

  const [conn] = await db
    .select()
    .from(agentConnections)
    .where(eq(agentConnections.tokenHash, hashToken(token)))
    .limit(1);

  if (!conn) {
    return { ok: false, reason: 'unauthorized' };
  }
  if (conn.status === 'revoked') {
    return { ok: false, reason: 'revoked', connectionId: conn.connectionId };
  }

  return {
    ok: true,
    userId: conn.userId,
    connectionId: conn.connectionId,
    agentName: conn.agentName,
  };
}

export async function retrieveContextForAgent(input: {
  userId: string;
  projectId?: string;
  taskId?: string;
  query?: string;
}) {
  await ensureDefaultWorkspaceForUser(input.userId);

  let project;
  if (input.projectId) {
    const [found] = await db
      .select()
      .from(projects)
      .where(eq(projects.id, input.projectId))
      .limit(1);
    if (!found) {
      throw new WorkspaceNotFoundError(`Project ${input.projectId} not found`);
    }
    if (found.userId !== input.userId) {
      throw new WorkspaceForbiddenError('Access denied to requested project');
    }
    project = found;
  } else {
    const [first] = await db
      .select()
      .from(projects)
      .where(eq(projects.userId, input.userId))
      .orderBy(projects.createdAt)
      .limit(1);
    if (!first) {
      throw new WorkspaceNotFoundError('No projects found for user');
    }
    project = first;
  }

  let projectTasks = await db
    .select()
    .from(tasks)
    .where(eq(tasks.projectId, project.id))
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

  return {
    project: {
      id: project.id,
      name: project.name,
      summary: project.summary,
    },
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
    lastConfirmedCheckpoint: project.lastConfirmedCheckpoint
      ? {
          ...project.lastConfirmedCheckpoint,
          disclaimer: CHECKPOINT_DISCLAIMER,
        }
      : {
          checkpointId: null,
          disclaimer: CHECKPOINT_DISCLAIMER,
        },
    agentInstructions: AGENT_UPDATE_INSTRUCTIONS,
  };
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
  suggestedTaskStatus?: TaskStatus;
}) {
  return db.transaction(async (tx) => {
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
        input.details ? `[${input.kind}] ${input.summary} — ${input.details}` : `[${input.kind}] ${input.summary}`
      );
      if (input.suggestedTaskStatus) {
        nextNotes.push(`[suggested_status:${input.suggestedTaskStatus}]`);
      }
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
