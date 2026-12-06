import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { and, desc, eq, gte, ilike, inArray, or, sql } from 'drizzle-orm';
import { db } from '@/db';
import {
  agentConnections,
  captures,
  contextUpdates,
  diagnosticLogs,
  memoryEntries,
  projects,
  sessions,
  tasks,
  type CaptureEventType,
  type CaptureSource,
  type ConfirmedCheckpointData,
} from '@/db/schema';
import { redactSecrets } from '@/lib/redact';
import {
  extractSummarySignals,
  summarizeIdleSessionsForUser,
  summarizeSession,
} from '@/lib/summarize';

export type ContextUpdateKind =
  | 'milestone'
  | 'task_update'
  | 'unfinished_work'
  | 'run_finished';

export type TaskStatus = 'todo' | 'in_progress' | 'done' | 'blocked';
export type TaskPriority = 'urgent' | 'high' | 'medium' | 'low';

export const CAPTURE_RATE_LIMIT_PER_MIN = 100;

export const CHECKPOINT_DISCLAIMER =
  'Reflects only updates confirmed saved by Neon Postgres. Does not guarantee or claim to contain unsent client work.';

export const AGENT_UPDATE_INSTRUCTIONS = [
  'Automatic captures and "Where you stopped" summaries are collected automatically from Claude Code hooks, Codex sessions, and git commits.',
  'Use `get_task_context`, `list_projects_status`, and `search_memory` to resume where work stopped.',
  'Optional manual checkpoints can still be sent via `save_context_update` with a stable `updateId`.',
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

export interface IncomingCaptureEvent {
  eventType: CaptureEventType;
  content: string;
  filePath?: string | null;
  importance?: number;
  dedupeKey: string;
  createdAt?: string;
}

export interface IncomingCaptureBatch {
  source: CaptureSource;
  sessionId: string;
  startedAt?: string;
  endedAt?: string;
  sessionEnded?: boolean;
  project?: {
    name?: string;
    repoUrl?: string | null;
    localPathHint?: string | null;
  };
  events: IncomingCaptureEvent[];
}

export function normalizeRepoUrl(raw?: string | null): string | null {
  if (!raw) return null;
  const cleaned = redactSecrets(raw.trim());
  if (!cleaned) return null;

  // git@github.com:owner/repo.git -> https://github.com/owner/repo
  const scpMatch = /^git@([^:]+):(.+)$/i.exec(cleaned);
  if (scpMatch) {
    const host = scpMatch[1].toLowerCase();
    const repoPath = scpMatch[2].replace(/\.git$/i, '').replace(/\/+$/, '');
    return `https://${host}/${repoPath}`;
  }

  try {
    const url = new URL(cleaned);
    url.username = '';
    url.password = '';
    url.hash = '';
    url.search = '';
    const host = url.hostname.toLowerCase();
    const protocol = url.protocol === 'ssh:' ? 'https:' : url.protocol.toLowerCase();
    const pathname = url.pathname.replace(/\.git$/i, '').replace(/\/+$/, '');
    const port = url.port ? `:${url.port}` : '';
    return `${protocol}//${host}${port}${pathname}`;
  } catch {
    return cleaned.replace(/\.git$/i, '').replace(/\/+$/, '');
  }
}

export function deriveProjectNameFromRepo(
  repoUrl?: string | null,
  localPathHint?: string | null,
  explicitName?: string | null
): string {
  if (explicitName && explicitName.trim() && explicitName.trim() !== '.') {
    return redactSecrets(explicitName.trim()).slice(0, 80);
  }
  const normalized = normalizeRepoUrl(repoUrl);
  if (normalized) {
    const parts = normalized.split('/').filter(Boolean);
    const last = parts[parts.length - 1];
    if (last && last !== '.') return last.slice(0, 80);
  }
  if (localPathHint && localPathHint.trim()) {
    const cleaned = redactSecrets(localPathHint.trim()).replace(/\\/g, '/').replace(/\/+$/, '');
    const parts = cleaned.split('/').filter(Boolean);
    const last = parts[parts.length - 1];
    if (last && last !== '.') return last.slice(0, 80);
  }
  return 'unnamed-project';
}

export async function resolveOrCreateProjectForCapture(
  userId: string,
  meta?: { name?: string; repoUrl?: string | null; localPathHint?: string | null }
) {
  const normalizedRepo = normalizeRepoUrl(meta?.repoUrl);
  const cleanLocalHint = meta?.localPathHint?.trim()
    ? redactSecrets(meta.localPathHint.trim())
    : null;
  const projectName = deriveProjectNameFromRepo(normalizedRepo, cleanLocalHint, meta?.name);

  if (normalizedRepo) {
    const [byRepo] = await db
      .select()
      .from(projects)
      .where(and(eq(projects.userId, userId), eq(projects.repoUrl, normalizedRepo)))
      .limit(1);
    if (byRepo) {
      if (cleanLocalHint && !byRepo.localPathHint) {
        const [updated] = await db
          .update(projects)
          .set({ localPathHint: cleanLocalHint, updatedAt: new Date() })
          .where(eq(projects.id, byRepo.id))
          .returning();
        return updated ?? byRepo;
      }
      return byRepo;
    }
  }

  if (cleanLocalHint) {
    const [byPath] = await db
      .select()
      .from(projects)
      .where(and(eq(projects.userId, userId), eq(projects.localPathHint, cleanLocalHint)))
      .limit(1);
    if (byPath) {
      // Only reuse path match if repo URL does not point to a different repo
      if (!normalizedRepo || !byPath.repoUrl || byPath.repoUrl === normalizedRepo) {
        if (normalizedRepo && !byPath.repoUrl) {
          const [updated] = await db
            .update(projects)
            .set({ repoUrl: normalizedRepo, name: projectName, updatedAt: new Date() })
            .where(eq(projects.id, byPath.id))
            .returning();
          return updated ?? byPath;
        }
        return byPath;
      }
    }
  }

  const projectId = `proj-${hashToken(
    `${userId}:${normalizedRepo ?? cleanLocalHint ?? projectName}`
  ).slice(0, 12)}`;

  const now = new Date();
  const [inserted] = await db
    .insert(projects)
    .values({
      id: projectId,
      userId,
      name: projectName,
      summary: normalizedRepo
        ? `Automatic captures for ${normalizedRepo}`
        : cleanLocalHint
          ? `Automatic captures for ${cleanLocalHint}`
          : 'Automatic captures workspace',
      repoUrl: normalizedRepo,
      localPathHint: cleanLocalHint,
      lastConfirmedCheckpoint: null,
      nextCheckpointSeq: 1,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .returning();

  if (inserted) {
    return inserted;
  }

  const [existing] = await db
    .select()
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.userId, userId)))
    .limit(1);

  if (existing) {
    return existing;
  }

  const fallbackId = `proj-${randomUUID().slice(0, 10)}`;
  const [created] = await db
    .insert(projects)
    .values({
      id: fallbackId,
      userId,
      name: projectName,
      summary: normalizedRepo
        ? `Automatic captures for ${normalizedRepo}`
        : 'Automatic captures workspace',
      repoUrl: normalizedRepo,
      localPathHint: cleanLocalHint,
      lastConfirmedCheckpoint: null,
      nextCheckpointSeq: 1,
      createdAt: now,
      updatedAt: now,
    })
    .returning();

  return created;
}

const memoryRateWindow = new Map<string, number[]>();

export async function checkCaptureRateLimit(
  connectionId: string,
  limitPerMinute: number = CAPTURE_RATE_LIMIT_PER_MIN
): Promise<{ allowed: boolean; count: number; limit: number; retryAfterSeconds: number }> {
  const nowMs = Date.now();
  const windowStart = new Date(nowMs - 60_000);

  // Reserve slot synchronously before awaiting DB so concurrent bursts cannot race past limit
  const timestamps = (memoryRateWindow.get(connectionId) ?? []).filter((t) => t > nowMs - 60_000);
  if (timestamps.length >= limitPerMinute) {
    memoryRateWindow.set(connectionId, timestamps);
    return {
      allowed: false,
      count: timestamps.length,
      limit: limitPerMinute,
      retryAfterSeconds: 60,
    };
  }
  timestamps.push(nowMs);
  memoryRateWindow.set(connectionId, timestamps);

  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(diagnosticLogs)
    .where(
      and(
        eq(diagnosticLogs.connectionId, connectionId),
        eq(diagnosticLogs.operation, 'api:capture'),
        gte(diagnosticLogs.timestamp, windowStart)
      )
    );

  const dbCount = row?.count ?? 0;
  if (dbCount >= limitPerMinute) {
    return {
      allowed: false,
      count: dbCount,
      limit: limitPerMinute,
      retryAfterSeconds: 60,
    };
  }

  return {
    allowed: true,
    count: Math.max(dbCount + 1, timestamps.length),
    limit: limitPerMinute,
    retryAfterSeconds: 0,
  };
}

export async function ingestCaptureBatch(
  userId: string,
  batch: IncomingCaptureBatch
) {
  await summarizeIdleSessionsForUser(userId);

  const project = await resolveOrCreateProjectForCapture(userId, batch.project);
  const now = new Date();

  const rawSessionKey = `${userId}:${batch.source}:${batch.sessionId}`;
  const dbSessionId = `sess-${hashToken(rawSessionKey).slice(0, 20)}`;

  const startedAt = batch.startedAt ? new Date(batch.startedAt) : now;
  const endedAt = batch.endedAt ? new Date(batch.endedAt) : null;
  const hasSessionEndEvent =
    Boolean(batch.sessionEnded) || batch.events.some((ev) => ev.eventType === 'session_end');

  let maxEventDate = now;
  for (const ev of batch.events) {
    if (ev.createdAt) {
      const parsed = new Date(ev.createdAt);
      if (!Number.isNaN(parsed.getTime()) && parsed.getTime() > maxEventDate.getTime()) {
        maxEventDate = parsed;
      }
    }
  }

  await db
    .insert(sessions)
    .values({
      id: dbSessionId,
      userId,
      projectId: project.id,
      source: batch.source,
      startedAt: Number.isNaN(startedAt.getTime()) ? now : startedAt,
      endedAt: hasSessionEndEvent ? endedAt ?? now : null,
      lastEventAt: maxEventDate,
      status: hasSessionEndEvent ? 'ended' : 'active',
    })
    .onConflictDoUpdate({
      target: sessions.id,
      set: {
        lastEventAt: sql`GREATEST(${sessions.lastEventAt}, ${maxEventDate})`,
        endedAt: hasSessionEndEvent ? endedAt ?? now : sessions.endedAt,
        status: hasSessionEndEvent
          ? 'ended'
          : sql`CASE WHEN ${sessions.status} = 'ended' THEN 'ended' ELSE 'active' END`,
      },
    });

  let inserted = 0;
  let merged = 0;
  let deduplicated = 0;

  for (const ev of batch.events) {
    const cleanContent = redactSecrets(ev.content ?? '').slice(0, 4000);
    const cleanFilePath = ev.filePath ? redactSecrets(ev.filePath).slice(0, 500) : null;
    if (!cleanContent && !cleanFilePath) {
      continue;
    }

    const importance = Math.max(0, Math.min(100, Math.round(ev.importance ?? 50)));
    const createdAt = ev.createdAt ? new Date(ev.createdAt) : now;
    const safeCreatedAt = Number.isNaN(createdAt.getTime()) ? now : createdAt;

    const dedupeInput =
      ev.eventType === 'file_edit' && cleanFilePath
        ? `${userId}:file_edit:${batch.source}:${dbSessionId}:${cleanFilePath}`
        : `${userId}:${ev.dedupeKey}`;
    const dbDedupeKey = hashToken(dedupeInput);
    const captureId = `cap-${hashToken(`${dbDedupeKey}`).slice(0, 20)}`;

    if (ev.eventType === 'file_edit') {
      const [existingFileEdit] = await db
        .select({ id: captures.id })
        .from(captures)
        .where(eq(captures.dedupeKey, dbDedupeKey))
        .limit(1);

      await db
        .insert(captures)
        .values({
          id: captureId,
          userId,
          projectId: project.id,
          sessionId: dbSessionId,
          source: batch.source,
          eventType: 'file_edit',
          content: cleanContent,
          filePath: cleanFilePath,
          importance,
          dedupeKey: dbDedupeKey,
          createdAt: safeCreatedAt,
        })
        .onConflictDoUpdate({
          target: captures.dedupeKey,
          set: {
            content: cleanContent,
            filePath: cleanFilePath,
            importance: sql`GREATEST(${captures.importance}, ${importance})`,
            createdAt: safeCreatedAt,
          },
        });

      if (existingFileEdit) {
        merged += 1;
      } else {
        inserted += 1;
      }
    } else {
      const rows = await db
        .insert(captures)
        .values({
          id: captureId,
          userId,
          projectId: project.id,
          sessionId: dbSessionId,
          source: batch.source,
          eventType: ev.eventType,
          content: cleanContent,
          filePath: cleanFilePath,
          importance,
          dedupeKey: dbDedupeKey,
          createdAt: safeCreatedAt,
        })
        .onConflictDoNothing({ target: captures.dedupeKey })
        .returning({ id: captures.id });

      if (rows.length > 0) {
        inserted += 1;
      } else {
        deduplicated += 1;
      }
    }
  }

  await db.update(projects).set({ updatedAt: maxEventDate }).where(eq(projects.id, project.id));

  let summaryResult = null;
  if (hasSessionEndEvent) {
    summaryResult = await summarizeSession(userId, dbSessionId, { markStatus: 'ended' });
  }

  return {
    ok: true as const,
    projectId: project.id,
    projectName: project.name,
    sessionId: dbSessionId,
    inserted,
    merged,
    deduplicated,
    summarized: Boolean(summaryResult),
    whereYouStopped: summaryResult?.entry.text ?? null,
  };
}

export async function getProjectStatusSummaries(userId: string) {
  await summarizeIdleSessionsForUser(userId);

  const userProjects = await db
    .select()
    .from(projects)
    .where(eq(projects.userId, userId))
    .orderBy(desc(projects.updatedAt));

  if (userProjects.length === 0) {
    return [];
  }

  const allMemory = await db
    .select()
    .from(memoryEntries)
    .where(and(eq(memoryEntries.userId, userId), eq(memoryEntries.kind, 'where_you_stopped')))
    .orderBy(desc(memoryEntries.createdAt));

  const allCaptures = await db
    .select()
    .from(captures)
    .where(eq(captures.userId, userId))
    .orderBy(desc(captures.createdAt));

  const latestMemoryByProject = new Map<string, (typeof allMemory)[number]>();
  for (const m of allMemory) {
    if (!latestMemoryByProject.has(m.projectId)) {
      latestMemoryByProject.set(m.projectId, m);
    }
  }

  const capturesByProject = new Map<string, (typeof allCaptures)[number][]>();
  for (const c of allCaptures) {
    const arr = capturesByProject.get(c.projectId) ?? [];
    arr.push(c);
    capturesByProject.set(c.projectId, arr);
  }

  const enriched = userProjects.map((proj) => {
    const latestMem = latestMemoryByProject.get(proj.id) ?? null;
    const projCaptures = capturesByProject.get(proj.id) ?? [];
    const latestCapture = projCaptures[0] ?? null;

    // Derive lastChange & nextStep cleanly from recent project captures
    const chronological = [...projCaptures].slice(0, 40).reverse();
    const signals = extractSummarySignals(chronological);

    const candidateTimestamps = [
      proj.updatedAt.getTime(),
      latestMem ? latestMem.createdAt.getTime() : 0,
      latestCapture ? latestCapture.createdAt.getTime() : 0,
    ];
    const lastActivityMs = Math.max(...candidateTimestamps);

    return {
      id: proj.id,
      name: proj.name,
      summary: proj.summary,
      repoUrl: proj.repoUrl,
      localPathHint: proj.localPathHint,
      whereYouStopped: latestMem?.text ?? null,
      whereYouStoppedAt: latestMem?.createdAt.toISOString() ?? null,
      lastChange: latestCapture ? signals.lastChange : proj.lastConfirmedCheckpoint?.summary ?? null,
      nextStep:
        projCaptures.length > 0
          ? signals.nextStep
          : 'Run another session or `agent-memory-collector sync` to update context.',
      lastSource: latestCapture?.source ?? 'manual',
      lastActivityAt: new Date(lastActivityMs).toISOString(),
      captureCount: projCaptures.length,
      lastConfirmedCheckpoint: proj.lastConfirmedCheckpoint ?? null,
      nextCheckpointSeq: proj.nextCheckpointSeq,
    };
  });

  enriched.sort(
    (a, b) => new Date(b.lastActivityAt).getTime() - new Date(a.lastActivityAt).getTime()
  );

  return enriched;
}

export async function getWorkspaceSnapshot(userId: string) {
  const projectSummaries = await getProjectStatusSummaries(userId);

  const recentCapturesRows = await db
    .select()
    .from(captures)
    .where(eq(captures.userId, userId))
    .orderBy(desc(captures.createdAt))
    .limit(250);

  const capturesByProject: Record<
    string,
    Array<{
      id: string;
      sessionId: string;
      source: string;
      eventType: string;
      content: string;
      filePath: string | null;
      importance: number;
      createdAt: string;
    }>
  > = {};

  for (const row of recentCapturesRows) {
    const list = capturesByProject[row.projectId] ?? [];
    if (list.length < 50) {
      list.push({
        id: row.id,
        sessionId: row.sessionId,
        source: row.source,
        eventType: row.eventType,
        content: row.content,
        filePath: row.filePath,
        importance: row.importance,
        createdAt: row.createdAt.toISOString(),
      });
      capturesByProject[row.projectId] = list;
    }
  }

  const userTasks = await db
    .select()
    .from(tasks)
    .where(eq(tasks.userId, userId))
    .orderBy(desc(tasks.updatedAt))
    .limit(50);

  const recentUpdates = await db
    .select()
    .from(contextUpdates)
    .where(eq(contextUpdates.userId, userId))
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
          .limit(25)
      : [];

  return {
    projects: projectSummaries,
    activeProject: projectSummaries[0] ?? null,
    capturesByProject,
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
        contextNotes: input.initialNote?.trim() ? [redactSecrets(input.initialNote.trim())] : [],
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
  await summarizeIdleSessionsForUser(input.userId);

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
    const userProjects = await db
      .select()
      .from(projects)
      .where(eq(projects.userId, input.userId))
      .orderBy(desc(projects.updatedAt));

    if (userProjects.length === 0) {
      return {
        project: null,
        whereYouStopped: null,
        recentCaptures: [],
        tasks: [],
        lastConfirmedCheckpoint: {
          checkpointId: null,
          disclaimer: CHECKPOINT_DISCLAIMER,
        },
        agentInstructions: AGENT_UPDATE_INSTRUCTIONS,
        message: 'No projects captured yet. Run `npx agent-memory-collector init` on your laptop first.',
      };
    }

    if (input.query?.trim()) {
      const q = input.query.trim().toLowerCase();
      project =
        userProjects.find(
          (p) =>
            p.name.toLowerCase().includes(q) ||
            (p.repoUrl && p.repoUrl.toLowerCase().includes(q)) ||
            (p.localPathHint && p.localPathHint.toLowerCase().includes(q))
        ) ?? userProjects[0];
    } else {
      project = userProjects[0];
    }
  }

  const [latestSummary] = await db
    .select()
    .from(memoryEntries)
    .where(
      and(
        eq(memoryEntries.userId, input.userId),
        eq(memoryEntries.projectId, project.id),
        eq(memoryEntries.kind, 'where_you_stopped')
      )
    )
    .orderBy(desc(memoryEntries.createdAt))
    .limit(1);

  const recentCaptures = await db
    .select()
    .from(captures)
    .where(and(eq(captures.userId, input.userId), eq(captures.projectId, project.id)))
    .orderBy(desc(captures.createdAt))
    .limit(15);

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
      repoUrl: project.repoUrl,
      localPathHint: project.localPathHint,
    },
    whereYouStopped: latestSummary
      ? {
          id: latestSummary.id,
          sessionId: latestSummary.sessionId,
          text: latestSummary.text,
          createdAt: latestSummary.createdAt.toISOString(),
        }
      : null,
    recentCaptures: recentCaptures.map((c) => ({
      id: c.id,
      source: c.source,
      eventType: c.eventType,
      content: c.content,
      filePath: c.filePath,
      importance: c.importance,
      createdAt: c.createdAt.toISOString(),
    })),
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

export async function searchMemoryForAgent(input: {
  userId: string;
  query: string;
  project?: string;
}) {
  await summarizeIdleSessionsForUser(input.userId);

  const rawQuery = input.query.trim();
  if (!rawQuery) {
    return { query: rawQuery, matches: [] };
  }

  let projectIdsFilter: string[] | null = null;
  if (input.project?.trim()) {
    const projectQuery = input.project.trim();
    const matchingProjects = await db
      .select({ id: projects.id })
      .from(projects)
      .where(
        and(
          eq(projects.userId, input.userId),
          or(
            eq(projects.id, projectQuery),
            ilike(projects.name, `%${projectQuery}%`),
            ilike(projects.repoUrl, `%${projectQuery}%`)
          )
        )
      );
    projectIdsFilter = matchingProjects.map((p) => p.id);
    if (projectIdsFilter.length === 0) {
      return { query: rawQuery, project: projectQuery, matches: [] };
    }
  }

  const userProjects = await db
    .select({ id: projects.id, name: projects.name, repoUrl: projects.repoUrl })
    .from(projects)
    .where(eq(projects.userId, input.userId));
  const projectMap = new Map(userProjects.map((p) => [p.id, p]));

  const escapedLike = `%${rawQuery.replace(/[%_\\]/g, '\\$&')}%`;

  const memoryConditions = [
    eq(memoryEntries.userId, input.userId),
    or(
      sql`to_tsvector('english', coalesce(${memoryEntries.text}, '')) @@ websearch_to_tsquery('english', ${rawQuery})`,
      ilike(memoryEntries.text, escapedLike)
    ),
  ];
  if (projectIdsFilter) {
    memoryConditions.push(inArray(memoryEntries.projectId, projectIdsFilter));
  }

  const captureConditions = [
    eq(captures.userId, input.userId),
    or(
      sql`to_tsvector('english', coalesce(${captures.content}, '') || ' ' || coalesce(${captures.filePath}, '')) @@ websearch_to_tsquery('english', ${rawQuery})`,
      ilike(captures.content, escapedLike),
      ilike(captures.filePath, escapedLike)
    ),
  ];
  if (projectIdsFilter) {
    captureConditions.push(inArray(captures.projectId, projectIdsFilter));
  }

  const [memoryRows, captureRows] = await Promise.all([
    db
      .select()
      .from(memoryEntries)
      .where(and(...memoryConditions))
      .orderBy(desc(memoryEntries.createdAt))
      .limit(15),
    db
      .select()
      .from(captures)
      .where(and(...captureConditions))
      .orderBy(desc(captures.createdAt))
      .limit(20),
  ]);

  const combined = [
    ...memoryRows.map((m) => ({
      type: 'memory_entry' as const,
      id: m.id,
      projectId: m.projectId,
      projectName: projectMap.get(m.projectId)?.name ?? m.projectId,
      sessionId: m.sessionId,
      kind: m.kind,
      text: m.text,
      filePath: null as string | null,
      source: 'summarizer',
      createdAt: m.createdAt.toISOString(),
    })),
    ...captureRows.map((c) => ({
      type: 'capture' as const,
      id: c.id,
      projectId: c.projectId,
      projectName: projectMap.get(c.projectId)?.name ?? c.projectId,
      sessionId: c.sessionId,
      kind: c.eventType,
      text: c.content,
      filePath: c.filePath,
      source: c.source,
      createdAt: c.createdAt.toISOString(),
    })),
  ];

  combined.sort((a, b) => {
    const diff = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    if (diff !== 0) return diff;
    if (a.type !== b.type) return a.type === 'memory_entry' ? -1 : 1;
    return 0;
  });

  return {
    query: rawQuery,
    ...(input.project?.trim() ? { project: input.project.trim() } : {}),
    matches: combined.slice(0, 25),
  };
}

export async function listProjectsStatusForAgent(userId: string) {
  const summaries = await getProjectStatusSummaries(userId);
  return {
    projects: summaries.map((p) => ({
      projectId: p.id,
      name: p.name,
      repoUrl: p.repoUrl,
      localPathHint: p.localPathHint,
      whereYouStopped: p.whereYouStopped,
      whereYouStoppedAt: p.whereYouStoppedAt,
      lastChange: p.lastChange,
      nextStep: p.nextStep,
      lastSource: p.lastSource,
      lastActivityAt: p.lastActivityAt,
      captureCount: p.captureCount,
    })),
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
    const safeSummary = redactSecrets(input.summary);
    const safeDetails = input.details ? redactSecrets(input.details) : null;
    const safeUnfinished = input.unfinishedNotes ? redactSecrets(input.unfinishedNotes) : null;

    const [inserted] = await tx
      .insert(contextUpdates)
      .values({
        updateId: input.updateId,
        userId: input.userId,
        projectId: project.id,
        taskId: input.taskId ?? null,
        kind: input.kind,
        summary: safeSummary,
        details: safeDetails,
        unfinishedNotes: safeUnfinished,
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
      summary: safeSummary,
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
        safeDetails ? `[${input.kind}] ${safeSummary} — ${safeDetails}` : `[${input.kind}] ${safeSummary}`
      );
      if (input.suggestedTaskStatus) {
        nextNotes.push(`[suggested_status:${input.suggestedTaskStatus}]`);
      }
      const nextUnfinished = [...targetTask.unfinishedNotes];
      if (safeUnfinished) {
        nextUnfinished.push(safeUnfinished);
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
