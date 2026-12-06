import { createHash, randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '@/db';
import {
  devices,
  projectSources,
  projects,
  redactionAudit,
  sessionEvents,
  sessions,
  workflowStates,
} from '@/db/schema';
import { redactUnknown } from '@/lib/redact';
import {
  CRASH_TIMEOUT_MS,
  IDLE_TIMEOUT_MS,
  type InsertedSessionEvent,
  type SourceTool,
  type UpcastedEvent,
} from './types';
import { upcastEvent } from './upcast';

export const DEFAULT_WORKFLOW_STATES = [
  { name: 'Triage', category: 'triage', position: 0 },
  { name: 'Backlog', category: 'backlog', position: 1 },
  { name: 'Todo', category: 'unstarted', position: 2 },
  { name: 'In Progress', category: 'started', position: 3 },
  { name: 'Blocked', category: 'started', position: 4 },
  { name: 'Done', category: 'completed', position: 5 },
  { name: 'Canceled', category: 'canceled', position: 6 },
] as const;

export function normalizeGitRemote(remoteUrl: string): string {
  let clean = remoteUrl.trim();
  // Strip credentials if present in HTTPS URL
  clean = clean.replace(/^(https?:\/\/)([^/@]+@)/i, '$1');
  // Convert SCP-like ssh syntax git@github.com:org/repo -> github.com/org/repo
  clean = clean.replace(/^git@([^:]+):/i, '$1/');
  clean = clean.replace(/^ssh:\/\/(?:git@)?/i, '');
  clean = clean.replace(/^https?:\/\//i, '');
  clean = clean.replace(/\.git$/i, '');
  clean = clean.replace(/\/+$/, '');
  return clean.toLowerCase();
}

export function slugifyProjectName(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return slug || 'project';
}

export function computeRepoIdentity(
  projectName: string,
  remoteUrl?: string | null,
  localPathHint?: string | null
): string {
  const slug = slugifyProjectName(projectName);
  if (remoteUrl && remoteUrl.trim()) {
    const normalized = normalizeGitRemote(remoteUrl);
    const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 16);
    return `repo_${slug}__${hash}`;
  }
  if (localPathHint && localPathHint.trim()) {
    const hash = createHash('sha256').update(localPathHint.trim()).digest('hex').slice(0, 16);
    return `local_${slug}__${hash}`;
  }
  return `proj_${slug}`;
}

export function deriveTaskPrefix(projectName: string): string {
  const letters = projectName.replace(/[^A-Za-z]/g, '').toUpperCase();
  if (letters.length >= 2) return letters.slice(0, 3);
  return 'AM';
}

type TxLike = Parameters<Parameters<typeof db.transaction>[0]>[0] | typeof db;

export async function ensureWorkflowStatesForProject(
  tx: TxLike,
  projectId: string
): Promise<Array<{ id: string; name: string; category: string; position: number }>> {
  const existing = await tx
    .select()
    .from(workflowStates)
    .where(eq(workflowStates.projectId, projectId))
    .orderBy(workflowStates.position);

  if (existing.length >= DEFAULT_WORKFLOW_STATES.length) {
    return existing;
  }

  const existingNames = new Set(existing.map((s) => s.name));
  const missing = DEFAULT_WORKFLOW_STATES.filter((s) => !existingNames.has(s.name));
  if (missing.length > 0) {
    await tx
      .insert(workflowStates)
      .values(
        missing.map((s) => ({
          id: `ws-${randomUUID().slice(0, 10)}`,
          projectId,
          name: s.name,
          category: s.category,
          position: s.position,
        }))
      )
      .onConflictDoNothing();
  }

  return tx
    .select()
    .from(workflowStates)
    .where(eq(workflowStates.projectId, projectId))
    .orderBy(workflowStates.position);
}

export function makeSessionRowId(userId: string, sourceTool: string, externalSessionId: string): string {
  const hash = createHash('sha256')
    .update(`${userId}:${sourceTool}:${externalSessionId}`)
    .digest('hex')
    .slice(0, 20);
  return `ses-${hash}`;
}

export async function resolveOrCreateProjectTx(
  tx: TxLike,
  input: {
    userId: string;
    projectId?: string;
    projectName?: string;
    repoUrl?: string | null;
    localPathHint?: string | null;
    defaultBranch?: string | null;
    deviceId?: string | null;
    taskPrefix?: string;
  }
) {
  if (input.projectId) {
    const [byId] = await tx
      .select()
      .from(projects)
      .where(and(eq(projects.id, input.projectId), eq(projects.userId, input.userId)))
      .limit(1);
    if (byId) {
      await ensureWorkflowStatesForProject(tx, byId.id);
      return byId;
    }
  }

  const cleanName = input.projectName?.trim() || 'default-workspace';
  const repoIdentity = computeRepoIdentity(cleanName, input.repoUrl, input.localPathHint);
  const normalizedRemote = input.repoUrl?.trim() ? normalizeGitRemote(input.repoUrl) : null;

  const [bySource] = await tx
    .select()
    .from(projectSources)
    .where(
      and(
        eq(projectSources.userId, input.userId),
        eq(projectSources.repoIdentity, repoIdentity)
      )
    )
    .limit(1);

  if (bySource) {
    const [proj] = await tx
      .select()
      .from(projects)
      .where(eq(projects.id, bySource.projectId))
      .limit(1);
    if (proj) {
      await ensureWorkflowStatesForProject(tx, proj.id);
      return proj;
    }
  }

  const userProjects = await tx
    .select()
    .from(projects)
    .where(eq(projects.userId, input.userId));

  const matched = userProjects.find(
    (p) =>
      (p.repoIdentity && p.repoIdentity === repoIdentity) ||
      p.name.toLowerCase() === cleanName.toLowerCase()
  );

  if (matched) {
    await tx
      .insert(projectSources)
      .values({
        id: `psrc-${randomUUID().slice(0, 10)}`,
        projectId: matched.id,
        userId: input.userId,
        repoIdentity,
        remoteUrl: normalizedRemote,
        localPathHint: input.localPathHint ?? null,
        deviceId: input.deviceId ?? null,
      })
      .onConflictDoNothing();
    await ensureWorkflowStatesForProject(tx, matched.id);
    return matched;
  }

  const newProjectId = input.projectId && /^[a-z0-9-]+$/i.test(input.projectId)
    ? input.projectId
    : `proj-${randomUUID().slice(0, 10)}`;

  const [created] = await tx
    .insert(projects)
    .values({
      id: newProjectId,
      userId: input.userId,
      name: cleanName,
      summary: `Automatic capture & board memory for ${cleanName}.`,
      taskPrefix: input.taskPrefix ?? 'AM',
      repoIdentity,
      repoUrl: normalizedRemote,
      defaultBranch: input.defaultBranch?.trim() || 'main',
      captureEnabled: true,
      aiExtractorEnabled: false,
      captureSubagents: false,
    })
    .returning();

  await tx
    .insert(projectSources)
    .values({
      id: `psrc-${randomUUID().slice(0, 10)}`,
      projectId: created.id,
      userId: input.userId,
      repoIdentity,
      remoteUrl: normalizedRemote,
      localPathHint: input.localPathHint ?? null,
      deviceId: input.deviceId ?? null,
    })
    .onConflictDoNothing();

  await ensureWorkflowStatesForProject(tx, created.id);
  return created;
}

export async function insertEvents(input: {
  userId: string;
  projectId?: string;
  projectName?: string;
  repoUrl?: string | null;
  localPathHint?: string | null;
  defaultBranch?: string | null;
  deviceId?: string | null;
  deviceName?: string | null;
  events: Array<Record<string, unknown>>;
}): Promise<{
  project: typeof projects.$inferSelect;
  captureDisabled: boolean;
  inserted: InsertedSessionEvent[];
  deduplicatedCount: number;
  droppedPrivateCount: number;
  redactionCounts: Record<string, number>;
}> {
  const upcasted: UpcastedEvent[] = [];
  const redactionCounts: Record<string, number> = {};
  let droppedPrivateCount = 0;

  for (const raw of input.events) {
    const ev = upcastEvent(raw);
    const { value: redactedPayload, allPrivate } = redactUnknown(ev.payload, redactionCounts);
    if (allPrivate) {
      droppedPrivateCount += 1;
      continue;
    }
    ev.payload = (redactedPayload as Record<string, unknown>) ?? {};
    if (input.deviceId && !ev.deviceId) {
      ev.deviceId = input.deviceId;
    }
    upcasted.push(ev);
  }

  return db.transaction(async (tx) => {
    const devId = input.deviceId ?? upcasted[0]?.deviceId ?? null;
    if (devId) {
      await tx
        .insert(devices)
        .values({
          id: devId,
          userId: input.userId,
          name: input.deviceName?.trim() || devId,
          platform: 'linux',
          lastSeenAt: new Date(),
        })
        .onConflictDoUpdate({
          target: devices.id,
          set: {
            name: input.deviceName?.trim() || devId,
            lastSeenAt: new Date(),
          },
        });
    }

    const project = await resolveOrCreateProjectTx(tx, {
      userId: input.userId,
      projectId: input.projectId,
      projectName: input.projectName,
      repoUrl: input.repoUrl,
      localPathHint: input.localPathHint,
      defaultBranch: input.defaultBranch,
      deviceId: devId,
    });

    const isSystemControl =
      upcasted.length > 0 &&
      upcasted.every((e) => e.sourceTool === 'mcp' || e.sourceTool === 'dashboard');

    if (!project.captureEnabled && !isSystemControl) {
      return {
        project,
        captureDisabled: true,
        inserted: [],
        deduplicatedCount: 0,
        droppedPrivateCount,
        redactionCounts,
      };
    }

    // Record privacy-safe redaction counts only (never secret content)
    const dominantTool: SourceTool = upcasted[0]?.sourceTool ?? 'antigravity';
    for (const [rtype, cnt] of Object.entries(redactionCounts)) {
      if (cnt > 0) {
        await tx.insert(redactionAudit).values({
          userId: input.userId,
          projectId: project.id,
          sourceTool: dominantTool,
          redactionType: rtype,
          count: cnt,
        });
      }
    }

    if (upcasted.length === 0) {
      return {
        project,
        captureDisabled: false,
        inserted: [],
        deduplicatedCount: 0,
        droppedPrivateCount,
        redactionCounts,
      };
    }

    // Acquire project advisory lock so commit order === seq order with zero gaps
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${project.id}))`);

    const keys = upcasted.map((e) => e.idempotencyKey);
    const existingKeys = new Set(
      (
        await tx
          .select({ idempotencyKey: sessionEvents.idempotencyKey })
          .from(sessionEvents)
          .where(
            and(
              eq(sessionEvents.userId, input.userId),
              inArray(sessionEvents.idempotencyKey, keys)
            )
          )
      ).map((r) => r.idempotencyKey)
    );

    const fresh: UpcastedEvent[] = [];
    const seenInBatch = new Set<string>();
    for (const ev of upcasted) {
      if (existingKeys.has(ev.idempotencyKey) || seenInBatch.has(ev.idempotencyKey)) {
        continue;
      }
      seenInBatch.add(ev.idempotencyKey);
      fresh.push(ev);
    }

    const deduplicatedCount = upcasted.length - fresh.length;
    if (fresh.length === 0) {
      return {
        project,
        captureDisabled: false,
        inserted: [],
        deduplicatedCount,
        droppedPrivateCount,
        redactionCounts,
      };
    }

    // Upsert sessions before inserting events
    for (const ev of fresh) {
      const sesRowId = makeSessionRowId(input.userId, ev.sourceTool, ev.sessionId);
      let resolvedParentId: string | null = null;
      if (ev.parentSessionId) {
        const candidateParentRowId = makeSessionRowId(
          input.userId,
          ev.sourceTool,
          ev.parentSessionId
        );
        const [existingParent] = await tx
          .select({ id: sessions.id })
          .from(sessions)
          .where(
            and(
              eq(sessions.userId, input.userId),
              eq(sessions.externalSessionId, ev.parentSessionId)
            )
          )
          .limit(1);
        resolvedParentId = existingParent?.id ?? candidateParentRowId;

        if (!existingParent) {
          await tx
            .insert(sessions)
            .values({
              id: resolvedParentId,
              userId: input.userId,
              projectId: project.id,
              sourceTool: ev.sourceTool,
              externalSessionId: ev.parentSessionId,
              startedAt: ev.occurredAt,
              lastEventAt: ev.occurredAt,
              isSubagent: false,
              generation: 0,
              deviceId: ev.deviceId,
            })
            .onConflictDoNothing();
        }
      }

      const explicitEnd =
        ev.type === 'session_end'
          ? ev.endReason || 'stop'
          : ev.type === 'idle'
            ? 'idle'
            : ev.endReason;

      const endedAt =
        ev.type === 'session_end' || ev.type === 'idle' || ev.endReason === 'crash'
          ? ev.occurredAt
          : null;

      await tx
        .insert(sessions)
        .values({
          id: sesRowId,
          userId: input.userId,
          projectId: project.id,
          sourceTool: ev.sourceTool,
          externalSessionId: ev.sessionId,
          startedAt: ev.occurredAt,
          lastEventAt: ev.occurredAt,
          endedAt,
          endReason: explicitEnd ?? null,
          parentSessionId: resolvedParentId,
          isSubagent: ev.isSubagent,
          subagentType: ev.subagentType,
          generation: ev.generation,
          deviceId: ev.deviceId,
        })
        .onConflictDoUpdate({
          target: [sessions.userId, sessions.sourceTool, sessions.externalSessionId],
          set: {
            lastEventAt: sql`GREATEST(${sessions.lastEventAt}, ${ev.occurredAt})`,
            generation: sql`GREATEST(${sessions.generation}, ${ev.generation})`,
            ...(resolvedParentId ? { parentSessionId: resolvedParentId } : {}),
            ...(ev.isSubagent ? { isSubagent: true } : {}),
            ...(ev.subagentType ? { subagentType: ev.subagentType } : {}),
            ...(endedAt
              ? { endedAt, endReason: explicitEnd ?? 'stop' }
              : ev.type === 'prompt' || ev.type === 'file_edit' || ev.type === 'command'
                ? { endedAt: null, endReason: null }
                : {}),
          },
        });
    }

    const [maxRow] = await tx
      .select({ maxSeq: sql<number>`COALESCE(MAX(${sessionEvents.seq}), 0)::bigint` })
      .from(sessionEvents)
      .where(eq(sessionEvents.projectId, project.id));

    let nextSeq = Number(maxRow?.maxSeq ?? 0) + 1;

    const valuesToInsert = fresh.map((ev) => ({
      userId: input.userId,
      projectId: project.id,
      sessionId: ev.sessionId,
      seq: nextSeq++,
      sourceTool: ev.sourceTool,
      type: ev.type,
      modelName: ev.modelName,
      deviceId: ev.deviceId,
      payload: ev.payload,
      schemaVersion: ev.schemaVersion,
      idempotencyKey: ev.idempotencyKey,
      occurredAt: ev.occurredAt,
    }));

    const insertedRows = await tx
      .insert(sessionEvents)
      .values(valuesToInsert)
      .onConflictDoNothing({ target: [sessionEvents.userId, sessionEvents.idempotencyKey] })
      .returning();

    const inserted: InsertedSessionEvent[] = insertedRows.map((r) => ({
      ...r,
      seq: Number(r.seq),
      sourceTool: r.sourceTool as SourceTool,
      type: r.type as InsertedSessionEvent['type'],
      payload: r.payload ?? {},
    }));

    return {
      project,
      captureDisabled: false,
      inserted,
      deduplicatedCount,
      droppedPrivateCount,
      redactionCounts,
    };
  });
}

export async function sweepSessionTimeouts(
  projectId: string,
  now = new Date()
): Promise<{ idled: number; crashed: number }> {
  const openSessions = await db
    .select()
    .from(sessions)
    .where(and(eq(sessions.projectId, projectId), isNull(sessions.endedAt)));

  let idled = 0;
  let crashed = 0;

  for (const s of openSessions) {
    const elapsedMs = now.getTime() - s.lastEventAt.getTime();
    if (elapsedMs >= CRASH_TIMEOUT_MS) {
      await db
        .update(sessions)
        .set({
          endedAt: new Date(s.lastEventAt.getTime() + CRASH_TIMEOUT_MS),
          endReason: 'crash',
        })
        .where(eq(sessions.id, s.id));
      crashed += 1;
    } else if (elapsedMs >= IDLE_TIMEOUT_MS) {
      await db
        .update(sessions)
        .set({
          endedAt: new Date(s.lastEventAt.getTime() + IDLE_TIMEOUT_MS),
          endReason: 'idle',
        })
        .where(eq(sessions.id, s.id));
      idled += 1;
    }
  }

  return { idled, crashed };
}
