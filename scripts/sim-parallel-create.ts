import '../lib/dbGuardInit';
import { randomUUID } from 'node:crypto';
import { getPool } from '../db';
import { createProjectForUser, createTaskViaBus } from '../lib/workspace';

async function main() {
  const nIdx = process.argv.indexOf('--n');
  const count = nIdx >= 0 ? Number(process.argv[nIdx + 1] ?? 20) : 20;
  const userId = process.env.SIM_USER_ID || `parallel-${randomUUID().slice(0, 8)}`;
  const proj = await createProjectForUser(userId, { name: `parallel-proj-${Date.now()}` });

  const created = await Promise.all(
    Array.from({ length: count }, (_, idx) =>
      createTaskViaBus(userId, {
        projectId: proj.id,
        title: `Parallel task ${idx + 1}`,
        actorType: 'human',
        sourceTool: 'dashboard',
      })
    )
  );

  const distinctIds = new Set(created.map((t) => t.identifier));
  console.log(
    JSON.stringify({
      projectId: proj.id,
      requested: count,
      created: created.length,
      distinctIdentifiers: distinctIds.size,
      sample: created.slice(0, 5).map((t) => t.identifier),
    })
  );
  if (distinctIds.size !== count) {
    process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await getPool().end().catch(() => undefined);
  });
