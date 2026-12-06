import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { db, getPool } from '@/db';
import { captures, memoryEntries, projects, sessions } from '@/db/schema';
import { composeWhereYouStoppedParagraph, summarizeIdleSessionsForUser } from '@/lib/summarize';

describe('Rule-based "Where you stopped" Summarizer', () => {
  const testUserIds: string[] = [];

  afterAll(async () => {
    for (const uid of testUserIds) {
      await db.delete(projects).where(eq(projects.userId, uid)).catch(() => undefined);
    }
    await getPool().end().catch(() => undefined);
  });

  it('produces one paragraph <= 120 words including edited file, latest commit, failing command, and next step', () => {
    const longFiller = 'word '.repeat(200);
    const result = composeWhereYouStoppedParagraph({
      projectName: 'payments-api',
      captures: [
        {
          eventType: 'prompt',
          source: 'claude_code',
          content: `Fix webhook signature verification and check ${longFiller}`,
        },
        {
          eventType: 'file_edit',
          source: 'claude_code',
          filePath: 'src/webhooks/stripe.ts',
          content: 'Edited src/webhooks/stripe.ts (4 edits in session)',
        },
        {
          eventType: 'commit',
          source: 'git',
          content: 'commit abc1234: Refactor raw body parser for webhook signatures',
        },
        {
          eventType: 'command',
          source: 'claude_code',
          content: 'Command (failed): npm test -- webhook.test.ts -> expected 200 got 400',
        },
        {
          eventType: 'note',
          source: 'claude_code',
          content: `Updated stripe.ts parser ${longFiller}\nTODO: update test fixture timestamp tolerance`,
        },
      ],
    });

    const words = result.text.trim().split(/\s+/).filter(Boolean);
    expect(words.length).toBeLessThanOrEqual(120);
    expect(result.lastEditedFile).toBe('src/webhooks/stripe.ts');
    expect(result.text).toContain('src/webhooks/stripe.ts');
    expect(result.text).toContain('Refactor raw body parser for webhook signatures');
    expect(result.endedOnFailure).toBe(true);
    expect(result.text.toLowerCase()).toContain('failing command');
    expect(result.text).toContain('TODO: update test fixture timestamp tolerance');
  });

  it('summarizes active sessions that have gone quiet for 15 minutes', async () => {
    const userId = `sum-user-${randomUUID().slice(0, 8)}`;
    testUserIds.push(userId);
    const projectId = `proj-${randomUUID().slice(0, 8)}`;
    const idleSessionId = `sess-idle-${randomUUID().slice(0, 8)}`;
    const activeSessionId = `sess-active-${randomUUID().slice(0, 8)}`;

    const now = new Date();
    const sixteenMinAgo = new Date(now.getTime() - 16 * 60 * 1000);
    const twoMinAgo = new Date(now.getTime() - 2 * 60 * 1000);

    await db.insert(projects).values({
      id: projectId,
      userId,
      name: 'idle-test-repo',
      summary: 'Idle check project',
      nextCheckpointSeq: 1,
    });

    await db.insert(sessions).values([
      {
        id: idleSessionId,
        userId,
        projectId,
        source: 'claude_code',
        startedAt: sixteenMinAgo,
        lastEventAt: sixteenMinAgo,
        status: 'active',
      },
      {
        id: activeSessionId,
        userId,
        projectId,
        source: 'codex',
        startedAt: twoMinAgo,
        lastEventAt: twoMinAgo,
        status: 'active',
      },
    ]);

    await db.insert(captures).values([
      {
        id: `cap-${randomUUID().slice(0, 8)}`,
        userId,
        projectId,
        sessionId: idleSessionId,
        source: 'claude_code',
        eventType: 'file_edit',
        filePath: 'lib/auth.ts',
        content: 'Edited lib/auth.ts',
        importance: 80,
        dedupeKey: `idle-test-${randomUUID()}`,
        createdAt: sixteenMinAgo,
      },
      {
        id: `cap-${randomUUID().slice(0, 8)}`,
        userId,
        projectId,
        sessionId: activeSessionId,
        source: 'codex',
        eventType: 'file_edit',
        filePath: 'lib/active.ts',
        content: 'Edited lib/active.ts',
        importance: 80,
        dedupeKey: `active-test-${randomUUID()}`,
        createdAt: twoMinAgo,
      },
    ]);

    const summarized = await summarizeIdleSessionsForUser(userId, now);
    expect(summarized).toHaveLength(1);
    expect(summarized[0].entry.sessionId).toBe(idleSessionId);
    expect(summarized[0].entry.text).toContain('lib/auth.ts');

    const [idleRow] = await db.select().from(sessions).where(eq(sessions.id, idleSessionId));
    const [activeRow] = await db.select().from(sessions).where(eq(sessions.id, activeSessionId));
    expect(idleRow.status).toBe('idle');
    expect(activeRow.status).toBe('active');

    const memRows = await db.select().from(memoryEntries).where(eq(memoryEntries.userId, userId));
    expect(memRows).toHaveLength(1);
  });
});
