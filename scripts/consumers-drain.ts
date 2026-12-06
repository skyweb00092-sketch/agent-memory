import '../lib/dbGuardInit';
import { getPool } from '../db';
import { drainAllConsumers } from '../lib/consumers';

async function main() {
  const pIdx = process.argv.indexOf('--project');
  const projectId = pIdx >= 0 ? process.argv[pIdx + 1] : process.env.PROJECT_ID;
  if (!projectId) {
    throw new Error('Usage: npm run consumers:drain -- --project <projectId>');
  }
  const result = await drainAllConsumers(projectId);
  console.log(JSON.stringify(result));
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await getPool().end().catch(() => undefined);
  });
