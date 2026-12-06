import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { db, getPool } from '@/db';
import { agentConnections, captures, diagnosticLogs, memoryEntries, projects } from '@/db/schema';
import { handleCapturePost } from '@/lib/captureHandler';
import {
  authorizeAgentConnection,
  getWorkspaceSnapshot,
  ingestCaptureBatch,
  listProjectsStatusForAgent,
  retrieveContextForAgent,
  revokeAgentConnection,
  searchMemoryForAgent,
} from '@/lib/workspace';

describe('Automatic Capture API, Deduplication, Isolation & MCP Search', () => {
  const createdUsers: string[] = [];
  const createdConnections: string[] = [];

  afterAll(async () => {
    for (const connId of createdConnections) {
      await db.delete(diagnosticLogs).where(eq(diagnosticLogs.connectionId, connId)).catch(() => undefined);
    }
    for (const uid of createdUsers) {
      await db.delete(agentConnections).where(eq(agentConnections.userId, uid)).catch(() => undefined);
      await db.delete(projects).where(eq(projects.userId, uid)).catch(() => undefined);
    }
    await getPool().end().catch(() => undefined);
  });

  it('starts brand-new users with empty state and no hard-coded sample project', async () => {
    const newUser = `empty-user-${randomUUID().slice(0, 8)}`;
    createdUsers.push(newUser);

    const snapshot = await getWorkspaceSnapshot(newUser);
    expect(snapshot.projects).toHaveLength(0);
    expect(snapshot.activeProject).toBeNull();

    const mcpCtx = await retrieveContextForAgent({ userId: newUser });
    expect(mcpCtx.project).toBeNull();
    expect(mcpCtx.whereYouStopped).toBeNull();
  });

  it('user isolation', async () => {
    const userA = `iso-a-${randomUUID().slice(0, 8)}`;
    const userB = `iso-b-${randomUUID().slice(0, 8)}`;
    createdUsers.push(userA, userB);

    const uniqueSecretPhrase = `quantum-flamingo-${randomUUID().slice(0, 8)}`;
    const ingested = await ingestCaptureBatch(userA, {
      source: 'claude_code',
      sessionId: `sess-iso-${randomUUID().slice(0, 8)}`,
      sessionEnded: true,
      project: {
        name: 'user-a-private-repo',
        repoUrl: `https://github.com/test/${uniqueSecretPhrase}.git`,
      },
      events: [
        {
          eventType: 'prompt',
          content: `Private prompt for ${uniqueSecretPhrase}`,
          importance: 75,
          dedupeKey: `iso-p-${uniqueSecretPhrase}`,
        },
        {
          eventType: 'file_edit',
          filePath: 'src/private.ts',
          content: `Edited src/private.ts for ${uniqueSecretPhrase}`,
          importance: 80,
          dedupeKey: `iso-e-${uniqueSecretPhrase}`,
        },
      ],
    });

    // User B cannot search, list, retrieve, or view User A's project, captures, or summaries
    const searchB = await searchMemoryForAgent({ userId: userB, query: uniqueSecretPhrase });
    expect(searchB.matches).toHaveLength(0);

    const statusB = await listProjectsStatusForAgent(userB);
    expect(statusB.projects.some((p) => p.projectId === ingested.projectId)).toBe(false);

    const snapB = await getWorkspaceSnapshot(userB);
    expect(snapB.projects.some((p) => p.id === ingested.projectId)).toBe(false);

    await expect(
      retrieveContextForAgent({ userId: userB, projectId: ingested.projectId })
    ).rejects.toThrow(/Access denied/i);

    const memA = await db.select().from(memoryEntries).where(eq(memoryEntries.userId, userA));
    expect(memA).toHaveLength(1);
    expect(memA[0].text).toContain(uniqueSecretPhrase);
  });

  it('deduplicates replayed session events, collapses 20 edits to one row, and separates projects by git remote', async () => {
    const userId = `dedupe-user-${randomUUID().slice(0, 8)}`;
    createdUsers.push(userId);
    const { connection, internalSessionToken } = await authorizeAgentConnection(userId, 'cli-test');
    createdConnections.push(connection.connectionId);

    // 1. Unauthenticated request returns 401
    const unauthRes = await handleCapturePost(
      new Request('http://localhost/api/capture', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'claude_code',
          sessionId: 's1',
          events: [],
        }),
      })
    );
    expect(unauthRes.status).toBe(401);

    // 2. Same session events sent twice create NO duplicate rows
    const fixedSession = `sess-dedupe-${randomUUID().slice(0, 8)}`;
    const payload = {
      source: 'claude_code' as const,
      sessionId: fixedSession,
      sessionEnded: false,
      project: {
        repoUrl: `https://github.com/example/repo-alpha-${userId}.git`,
        localPathHint: `/tmp/repo-alpha-${userId}`,
      },
      events: [
        {
          eventType: 'prompt' as const,
          content: 'Implement auth handler with sk-leakedtoken12345678',
          dedupeKey: `prompt-${fixedSession}-1`,
        },
        {
          eventType: 'command' as const,
          content: 'Command (passed): npm test',
          dedupeKey: `cmd-${fixedSession}-1`,
        },
      ],
    };

    const req1 = new Request('http://localhost/api/capture', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${internalSessionToken}`,
      },
      body: JSON.stringify(payload),
    });
    const res1 = await handleCapturePost(req1);
    expect(res1.status).toBe(200);
    const countAfterFirst = (
      await db.select().from(captures).where(eq(captures.userId, userId))
    ).length;
    expect(countAfterFirst).toBe(2);

    const req2 = new Request('http://localhost/api/capture', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${internalSessionToken}`,
      },
      body: JSON.stringify(payload),
    });
    const res2 = await handleCapturePost(req2);
    expect(res2.status).toBe(200);
    const countAfterReplay = (
      await db.select().from(captures).where(eq(captures.userId, userId))
    ).length;
    expect(countAfterReplay).toBe(countAfterFirst);

    // Server defense-in-depth blanked sk- even if raw POST bypassed collector CLI
    const rowsAfter = await db.select().from(captures).where(eq(captures.userId, userId));
    expect(JSON.stringify(rowsAfter)).not.toContain('sk-leakedtoken12345678');

    // 3. 20 separate edit uploads for one file in the same session merge into ONE DB row
    for (let i = 1; i <= 20; i++) {
      const editRes = await handleCapturePost(
        new Request('http://localhost/api/capture', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${internalSessionToken}`,
          },
          body: JSON.stringify({
            source: 'claude_code',
            sessionId: fixedSession,
            project: payload.project,
            events: [
              {
                eventType: 'file_edit',
                filePath: 'src/target.ts',
                content: `Edited src/target.ts (${i} edits in session)`,
                dedupeKey: `edit-${i}`,
              },
            ],
          }),
        })
      );
      expect(editRes.status).toBe(200);
    }

    const fileEditRows = await db
      .select()
      .from(captures)
      .where(and(eq(captures.userId, userId), eq(captures.eventType, 'file_edit')));
    expect(fileEditRows).toHaveLength(1);
    expect(fileEditRows[0].filePath).toBe('src/target.ts');
    expect(fileEditRows[0].content).toContain('20 edits');

    // 4. End session with commit + failing command, then verify second repo creates second project
    const endRes = await handleCapturePost(
      new Request('http://localhost/api/capture', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${internalSessionToken}`,
        },
        body: JSON.stringify({
          source: 'claude_code',
          sessionId: fixedSession,
          sessionEnded: true,
          project: payload.project,
          events: [
            {
              eventType: 'commit',
              content: 'commit deadbeef: Wire up capture endpoint',
              dedupeKey: `commit-${fixedSession}`,
            },
            {
              eventType: 'command',
              content: 'Command (failed): npm run test:e2e -> timeout on port 3000',
              dedupeKey: `fail-${fixedSession}`,
            },
            {
              eventType: 'note',
              content: 'Next step: bind ephemeral port in test script',
              dedupeKey: `note-${fixedSession}`,
            },
          ],
        }),
      })
    );
    expect(endRes.status).toBe(200);
    const endJson = await endRes.json();
    expect(endJson.batches[0].summarized).toBe(true);
    expect(endJson.batches[0].whereYouStopped).toContain('src/target.ts');
    expect(endJson.batches[0].whereYouStopped).toContain('Wire up capture endpoint');
    expect(endJson.batches[0].whereYouStopped.toLowerCase()).toContain('failing command');

    // Wait 20ms so second repo clearly has newest timestamp
    await new Promise((r) => setTimeout(r, 20));
    const repoBRes = await handleCapturePost(
      new Request('http://localhost/api/capture', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${internalSessionToken}`,
        },
        body: JSON.stringify({
          source: 'codex',
          sessionId: `sess-beta-${randomUUID().slice(0, 8)}`,
          sessionEnded: true,
          project: {
            repoUrl: `https://github.com/example/repo-beta-${userId}.git`,
          },
          events: [
            {
              eventType: 'file_edit',
              filePath: 'beta.ts',
              content: 'Edited beta.ts with zanzibar keyword',
              dedupeKey: `beta-${randomUUID()}`,
            },
          ],
        }),
      })
    );
    expect(repoBRes.status).toBe(200);

    // list_projects_status & search_memory return newest first
    const statusList = await listProjectsStatusForAgent(userId);
    expect(statusList.projects).toHaveLength(2);
    expect(statusList.projects[0].name).toContain('repo-beta');
    expect(statusList.projects[1].name).toContain('repo-alpha');

    const search = await searchMemoryForAgent({ userId, query: 'zanzibar' });
    expect(search.matches.length).toBeGreaterThan(0);
    expect(search.matches[0].projectName).toContain('repo-beta');

    // Privacy-safe diagnostics check
    const diags = await db
      .select()
      .from(diagnosticLogs)
      .where(eq(diagnosticLogs.connectionId, connection.connectionId));
    expect(diags.length).toBeGreaterThan(0);
    expect(JSON.stringify(diags)).not.toContain('zanzibar');
    expect(JSON.stringify(diags)).not.toContain('Wire up capture endpoint');
  });

  it(
    'blocks revoked collector connections and rate-limits after 100 requests in 1 minute with 429',
    async () => {
      const userId = `ratelimit-user-${randomUUID().slice(0, 8)}`;
      createdUsers.push(userId);
      const { connection, internalSessionToken } = await authorizeAgentConnection(
        userId,
        'rate-tester'
      );
      createdConnections.push(connection.connectionId);

      let okCount = 0;
      let rateLimitedCount = 0;
      for (let wave = 0; wave < 10; wave++) {
        const waveRes = await Promise.all(
          Array.from({ length: 20 }, () =>
            handleCapturePost(
              new Request('http://localhost/api/capture', {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${internalSessionToken}`,
                },
                body: JSON.stringify({
                  source: 'git',
                  sessionId: 'rate-sess',
                  project: { name: 'rate-proj' },
                  events: [],
                }),
              })
            )
          )
        );
        for (const res of waveRes) {
          if (res.status === 200) okCount++;
          else if (res.status === 429) rateLimitedCount++;
        }
      }
      expect(okCount).toBe(100);
      expect(rateLimitedCount).toBe(100);

      // Revoking connection immediately blocks uploads with 403 revoked
      await revokeAgentConnection(userId, connection.connectionId);
      const revokedRes = await handleCapturePost(
        new Request('http://localhost/api/capture', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${internalSessionToken}`,
          },
          body: JSON.stringify({
            source: 'git',
            sessionId: 'rate-sess',
            project: { name: 'rate-proj' },
            events: [{ eventType: 'commit', content: 'after revoke', dedupeKey: 'after-revoke' }],
          }),
        })
      );
      expect(revokedRes.status).toBe(403);
      const revokedJson = await revokedRes.json();
      expect(revokedJson.error).toBe('revoked');
    },
    30_000
  );
});
