import '../lib/dbGuardInit';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { db, getPool } from '../db';
import { projects, usageCounters } from '../db/schema';
import { drainAllConsumers } from '../lib/consumers';
import { resolveDatabaseBranchName } from '../lib/dbGuard';
import { insertEvents } from '../lib/events/bus';
import { hybridSearchMemories } from '../lib/search/hybrid';

interface EvalCase {
  id: string;
  kind: string;
  memory: string;
  query: string;
}

async function main() {
  const datasetPath = path.join(process.cwd(), 'tests', 'fixtures', 'recall-eval.json');
  const dataset = JSON.parse(fs.readFileSync(datasetPath, 'utf8')) as { cases: EvalCase[] };
  const testUserId = `eval-user-${randomUUID().slice(0, 8)}`;

  try {
    const ingest = await insertEvents({
      userId: testUserId,
      projectName: 'recall-eval-proj',
      events: dataset.cases.map((c, idx) => ({
        sessionId: `eval-ses-${idx}`,
        sourceTool: 'antigravity',
        type: 'assistant_final',
        idempotencyKey: `eval-ev-${testUserId}-${c.id}`,
        occurredAt: new Date(Date.now() + idx * 1000).toISOString(),
        payload: {
          content: c.memory,
          memoryKind: c.kind,
        },
      })),
    });

    await drainAllConsumers(ingest.project.id);

    let hits = 0;
    const misses: Array<{ id: string; query: string; expected: string }> = [];

    for (const c of dataset.cases) {
      const results = await hybridSearchMemories({
        userId: testUserId,
        projectId: ingest.project.id,
        query: c.query,
        limit: 5,
        skipUsageIncrement: true,
      });

      const found = results.some(
        (r) =>
          r.text.toLowerCase() === c.memory.toLowerCase() ||
          r.text.toLowerCase().includes(c.memory.slice(0, 24).toLowerCase()) ||
          c.memory.toLowerCase().includes(r.text.slice(0, 24).toLowerCase())
      );

      if (found) {
        hits += 1;
      } else {
        misses.push({ id: c.id, query: c.query, expected: c.memory });
      }
    }

    const total = dataset.cases.length;
    const recallAt5 = total > 0 ? hits / total : 0;

    fs.mkdirSync(path.join(process.cwd(), 'docs'), { recursive: true });
    const mdLines = [
      '# Hybrid Search Recall Evaluation (`C18`)',
      '',
      `- Date: ${new Date().toISOString()}`,
      `- Branch: ${resolveDatabaseBranchName()}`,
      `- Questions evaluated: ${total}`,
      `- Hits in top 5: ${hits}/${total}`,
      `- **recall@5**: \`${recallAt5.toFixed(4)}\` (threshold: \`>= 0.80\`)`,
      '',
      misses.length === 0
        ? 'All 32 evaluation queries matched in top-5 results.'
        : `## Misses (${misses.length})\n` +
          misses.map((m) => `- **${m.id}**: \`${m.query}\` (expected: ${m.expected})`).join('\n'),
      '',
    ];
    fs.writeFileSync(path.join(process.cwd(), 'docs', 'eval.md'), mdLines.join('\n'), 'utf8');

    console.log(`recall@5=${recallAt5.toFixed(4)} (${hits}/${total}) -> docs/eval.md`);
    if (recallAt5 < 0.8) {
      process.exitCode = 1;
    }
  } finally {
    await db.delete(projects).where(eq(projects.userId, testUserId)).catch(() => undefined);
    await db.delete(usageCounters).where(eq(usageCounters.userId, testUserId)).catch(() => undefined);
    await getPool().end().catch(() => undefined);
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
