import '../lib/dbGuardInit';
import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { getPool, db } from '../db';
import { projects } from '../db/schema';
import { drainAllConsumers } from '../lib/consumers';
import { insertEvents } from '../lib/events/bus';

function parseDurationMs(spec: string): number {
  const m = /^(\d+)\s*(ms|s|m|h|d)$/i.exec(spec.trim());
  if (!m) return 0;
  const n = Number(m[1]);
  switch (m[2].toLowerCase()) {
    case 'ms':
      return n;
    case 's':
      return n * 1000;
    case 'm':
      return n * 60 * 1000;
    case 'h':
      return n * 3600 * 1000;
    case 'd':
      return n * 86400 * 1000;
    default:
      return 0;
  }
}

function getArg(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  return undefined;
}

async function main() {
  const fixtureArg = getArg('fixture');
  if (!fixtureArg) {
    throw new Error('Usage: npm run sim:session -- --fixture <file> [--project <name>] [--clock-skew 16m]');
  }
  const userId = getArg('user') || process.env.SIM_USER_ID || 'sim-user-default';
  const projectName = getArg('project') || 'fixture-repo';
  const repoUrl = getArg('repo-url') || null;
  const deviceId = getArg('device') || 'sim-devbox';
  const clockSkewMs = parseDurationMs(getArg('clock-skew') || '0m');

  const fullPath = path.resolve(process.cwd(), fixtureArg);
  const lines = fs
    .readFileSync(fullPath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const now = new Date();
  const events = lines.map((line) => {
    const rec = JSON.parse(line) as Record<string, unknown>;
    if (typeof rec.relativeMinutesAgo === 'number') {
      rec.occurredAt = new Date(
        now.getTime() - rec.relativeMinutesAgo * 60 * 1000
      ).toISOString();
      delete rec.relativeMinutesAgo;
    }
    return rec;
  });

  const existingProj = await db
    .select()
    .from(projects)
    .where(eq(projects.name, projectName))
    .limit(1);

  const ingest = await insertEvents({
    userId,
    projectId: existingProj[0]?.id,
    projectName,
    repoUrl,
    deviceId,
    events,
  });

  const effectiveNow = new Date(now.getTime() + clockSkewMs);
  const drained = await drainAllConsumers(ingest.project.id, { now: effectiveNow });

  console.log(
    JSON.stringify({
      projectId: ingest.project.id,
      projectName: ingest.project.name,
      inserted: ingest.inserted.length,
      deduplicated: ingest.deduplicatedCount,
      timeouts: drained.timeouts,
    })
  );
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await getPool().end().catch(() => undefined);
  });
