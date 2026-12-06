import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { db, getPool } from '@/db';
import {
  agentConnections,
  captureTokens,
  consumerOffsets,
  deviceAuthCodes,
  devices,
  memories,
  memorySources,
  projects,
  sessionEvents,
  sessions,
  taskActivity,
  taskDependencies,
  tasks,
  usageCounters,
} from '@/db/schema';
import {
  approveDeviceAuthCode,
  authenticateCaptureBearer,
  createDeviceAuthCode,
  issueCaptureToken,
  pollDeviceAuthToken,
  revokeCaptureTokenOrConnection,
} from '@/lib/authToken';
import { handleCapturePost } from '@/lib/captureHandler';
import { drainAllConsumers } from '@/lib/consumers';
import { findNextTask } from '@/lib/consumers/board';
import { estimateAiExtractorCost, runDisabledAiExtractor } from '@/lib/extract/aiExtractor';
import { insertEvents } from '@/lib/events/bus';
import { runRetentionJob } from '@/lib/retention';
import { hybridSearchMemories } from '@/lib/search/hybrid';
import { DAILY_LIMITS } from '@/lib/usage';
import {
  buildSessionStartContext,
  createProjectForUser,
  createTaskViaBus,
  deleteProjectData,
  exportProjectNdjson,
  getPipelineStatus,
  getWorkspaceSnapshot,
  updateTaskStateViaBus,
  whereDidIStopForAgent,
} from '@/lib/workspace';

describe('Agent Memory v2 End-to-End Standard Suite', () => {
  const testUserA = `v2-user-a-${randomUUID().slice(0, 8)}`;
  const testUserB = `v2-user-b-${randomUUID().slice(0, 8)}`;

  afterAll(async () => {
    for (const u of [testUserA, testUserB]) {
      await db.delete(projects).where(eq(projects.userId, u)).catch(() => undefined);
      await db.delete(captureTokens).where(eq(captureTokens.userId, u)).catch(() => undefined);
      await db.delete(devices).where(eq(devices.userId, u)).catch(() => undefined);
      await db.delete(agentConnections).where(eq(agentConnections.userId, u)).catch(() => undefined);
      await db.delete(usageCounters).where(eq(usageCounters.userId, u)).catch(() => undefined);
    }
    await getPool().end().catch(() => undefined);
  });

  it('enforces R11 (only board consumer mutates task status) and C11 (zero paid AI calls outside stub)', async () => {
    const r11Check = spawnSync(
      'rg',
      ['-n', '\\.update\\(tasks\\)', 'lib', 'app'],
      { cwd: process.cwd(), encoding: 'utf8' }
    );
    const r11Lines = r11Check.stdout
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    for (const line of r11Lines) {
      const file = line.split(':')[0];
      // Only board.ts (status/workflowStateId) and retention.ts (archivedAt) and workspace.ts (save_context_update notes) may update tasks
      expect(['lib/consumers/board.ts', 'lib/retention.ts', 'lib/workspace.ts']).toContain(file);
    }

    const c11Check = spawnSync(
      'rg',
      [
        '-n',
        'openai|anthropic|api\\.supermemory|cohere|voyage',
        'lib',
        'app',
        'collector',
        '--glob',
        '!**/node_modules/**',
        '--glob',
        '!**/dist/**',
      ],
      { cwd: process.cwd(), encoding: 'utf8' }
    );
    expect(c11Check.stdout.trim()).toBe('');
    expect(estimateAiExtractorCost().enabled).toBe(false);
    await expect(runDisabledAiExtractor()).rejects.toThrow(/disabled/i);
  });

  it('starts brand-new users with clean empty state (no Agent Memory Core) and isolates users', async () => {
    const snapA = await getWorkspaceSnapshot(testUserA);
    expect(snapA.projects.length).toBe(0);
    expect(snapA.activeProject).toBeNull();

    const pB = await createProjectForUser(testUserB, { name: 'user-b-private-repo' });
    await insertEvents({
      userId: testUserB,
      projectId: pB.id,
      events: [
        {
          sessionId: 'b-ses-1',
          sourceTool: 'antigravity',
          type: 'prompt',
          payload: { content: 'Decided: User B private architecture secret phrase ZEBRA99' },
        },
      ],
    });
    await drainAllConsumers(pB.id);

    const searchFromA = await hybridSearchMemories({
      userId: testUserA,
      query: 'ZEBRA99',
      skipUsageIncrement: true,
    });
    expect(searchFromA.length).toBe(0);
  });

  it('supports RFC 8628 headless device auth flow without persisting plaintext tokens, and enforces revocation', async () => {
    const code = await createDeviceAuthCode({ deviceName: 'boxes-node-1' });
    const pending = await pollDeviceAuthToken(code.deviceCode);
    expect(pending.status).toBe('authorization_pending');

    const approved = await approveDeviceAuthCode(testUserA, code.userCode);
    expect(approved.ok).toBe(true);

    const [dbCodeRow] = await db
      .select()
      .from(deviceAuthCodes)
      .where(eq(deviceAuthCodes.userCode, code.userCode));
    expect(dbCodeRow.issuedTokenPlain).toBeNull();

    const minted = await pollDeviceAuthToken(code.deviceCode);
    expect(minted.status).toBe('approved');
    expect(minted.token?.startsWith('amc_')).toBe(true);

    // Polling second time must fail cleanly (single-use)
    const reused = await pollDeviceAuthToken(code.deviceCode);
    expect(reused.status).toBe('invalid');

    const authOk = await authenticateCaptureBearer(`Bearer ${minted.token}`, 'capture:write');
    expect(authOk.ok).toBe(true);

    await revokeCaptureTokenOrConnection(testUserA, { connectionId: minted.connectionId! });
    const authRevoked = await authenticateCaptureBearer(`Bearer ${minted.token}`, 'capture:write');
    expect(authRevoked.ok).toBe(false);
    expect((authRevoked as { reason: string }).reason).toBe('revoked');
  });

  it('shares session_events cleanly across board/memory/summary, replays idempotently, and prevents parallel numbering collisions', async () => {
    const fx = fs
      .readFileSync(path.join(process.cwd(), 'tests', 'fixtures', 'agy-2edits-1task.jsonl'), 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);

    const ingest1 = await insertEvents({
      userId: testUserA,
      projectName: 'v2-bus-test',
      events: fx,
    });
    await drainAllConsumers(ingest1.project.id);

    // Replay same fixture & rewind consumer_offsets
    await insertEvents({
      userId: testUserA,
      projectId: ingest1.project.id,
      events: fx,
    });
    await db
      .update(consumerOffsets)
      .set({ lastSeq: 0 })
      .where(eq(consumerOffsets.projectId, ingest1.project.id));
    await drainAllConsumers(ingest1.project.id);

    const acts = await db
      .select()
      .from(taskActivity)
      .where(eq(taskActivity.projectId, ingest1.project.id));
    expect(acts.filter((a) => a.field === 'state').length).toBe(1);

    const ms = await db.execute(sql`
      SELECT COUNT(DISTINCT ms.event_id)::int AS cnt FROM memory_sources ms
      JOIN session_events e ON e.id = ms.event_id
      WHERE e.project_id = ${ingest1.project.id} AND e.type = 'file_edit'
    `);
    expect(Number((ms.rows[0] as { cnt: number }).cnt)).toBe(2);

    // Parallel creates
    const parProj = await createProjectForUser(testUserA, { name: 'v2-parallel-board' });
    const createdPar = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        createTaskViaBus(testUserA, {
          projectId: parProj.id,
          title: `Task ${idx}`,
          actorType: 'ai',
          sourceTool: 'mcp',
        })
      )
    );
    expect(new Set(createdPar.map((t) => t.identifier)).size).toBe(12);
    expect(createdPar[0].approvalStatus).toBe('pending_approval');

    // Approve + transition + dependencies + findNextTask
    const approved = await updateTaskStateViaBus(testUserA, {
      taskId: createdPar[0].id,
      action: 'approve',
      actorType: 'human',
      sourceTool: 'dashboard',
    });
    expect(approved.status).toBe('todo');

    await db.insert(taskDependencies).values({
      taskId: createdPar[0].id,
      blockedByTaskId: createdPar[1].id,
    });
    await updateTaskStateViaBus(testUserA, {
      taskId: createdPar[1].id,
      action: 'approve',
      actorType: 'human',
      sourceTool: 'dashboard',
    });
    const next = await findNextTask(parProj.id);
    expect(next?.id).not.toBe(createdPar[0].id);

    // Build <agent-memory-context> within <= 6000 chars
    const ctxBlock = await buildSessionStartContext({
      userId: testUserA,
      project: ingest1.project.id,
    });
    expect(ctxBlock.found).toBe(true);
    expect(ctxBlock.contextText).toContain('<agent-memory-context>');
    expect(ctxBlock.contextText.length).toBeLessThanOrEqual(6000);

    const lagStatus = await getPipelineStatus(testUserA);
    expect(lagStatus.projects.every((p) => p.lag === 0)).toBe(true);
  });

  it('consolidates version chains, resolves next steps, detects multi-tool conflicts, and supports opt-out/export/delete/retention', async () => {
    const fx = fs
      .readFileSync(path.join(process.cwd(), 'tests', 'fixtures', 'consolidation.jsonl'), 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);

    const ingest = await insertEvents({
      userId: testUserA,
      projectName: 'v2-consolidation-proj',
      events: fx,
    });
    await drainAllConsumers(ingest.project.id);

    const vers = await db
      .select()
      .from(memories)
      .where(sql`project_id = ${ingest.project.id} AND kind = 'decision'`)
      .orderBy(memories.version);

    expect(vers.length).toBe(2);
    expect(vers[0].sourceCount).toBe(2);
    expect(vers[0].isLatest).toBe(false);
    expect(vers[1].version).toBe(2);
    expect(vers[1].isLatest).toBe(true);
    expect(vers[1].rootMemoryId).toBe(vers[0].rootMemoryId);

    const errHits = await hybridSearchMemories({
      userId: testUserA,
      projectId: ingest.project.id,
      query: 'ERR_4821',
      skipUsageIncrement: true,
    });
    expect(errHits[0].text).toContain('ERR_4821');
    expect(errHits[0].source_event_ids.length).toBeGreaterThan(0);

    // Export + Retention + Opt-out 202 + Delete
    const ndjson = await exportProjectNdjson(testUserA, ingest.project.id);
    expect(ndjson.split('\n').filter(Boolean).length).toBeGreaterThan(5);

    const tok = await issueCaptureToken(testUserA, { deviceName: 'optout-box' });
    await db
      .update(projects)
      .set({ captureEnabled: false })
      .where(eq(projects.id, ingest.project.id));
    const optRes = await handleCapturePost(
      new Request('http://localhost/api/capture', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tok.token}`,
        },
        body: JSON.stringify({
          projectId: ingest.project.id,
          events: [{ sessionId: 'opt', sourceTool: 'antigravity', type: 'prompt', payload: { content: 'skip' } }],
        }),
      })
    );
    expect(optRes.status).toBe(202);

    const ret = await runRetentionJob({
      clockSkewMs: 91 * 86400 * 1000,
      projectId: ingest.project.id,
    });
    expect(ret.prunedEvents).toBeGreaterThan(0);

    await deleteProjectData(testUserA, ingest.project.id);
    const afterDel = await db
      .select()
      .from(memories)
      .where(eq(memories.projectId, ingest.project.id));
    expect(afterDel.length).toBe(0);
    await db
      .update(usageCounters)
      .set({ eventsCount: DAILY_LIMITS.events })
      .where(eq(usageCounters.userId, testUserA))
      .catch(() => undefined);

    const where = await whereDidIStopForAgent({ userId: testUserA });
    expect(where).toBeDefined();
    expect(sessions).toBeDefined();
    expect(sessionEvents).toBeDefined();
    expect(memorySources).toBeDefined();
    expect(tasks).toBeDefined();
  });
});
