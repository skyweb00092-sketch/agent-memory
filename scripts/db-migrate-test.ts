import path from 'node:path';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { assertTestDatabaseGuard, resolveDatabaseBranchName } from '../lib/dbGuard';

async function main() {
  assertTestDatabaseGuard();

  const url = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
  if (!url) {
    throw new Error('DATABASE_URL_UNPOOLED or DATABASE_URL is required');
  }

  const pool = new Pool({ connectionString: url, max: 2 });
  try {
    const db = drizzle(pool);
    const before = await pool
      .query(`SELECT COUNT(*)::int AS cnt FROM drizzle.__drizzle_migrations`)
      .then((r) => Number(r.rows[0]?.cnt ?? 0))
      .catch(() => 0);

    await db.execute(sql`CREATE EXTENSION IF NOT EXISTS vector`);
    await migrate(db, { migrationsFolder: path.join(process.cwd(), 'drizzle') });

    const after = await pool
      .query(`SELECT COUNT(*)::int AS cnt FROM drizzle.__drizzle_migrations`)
      .then((r) => Number(r.rows[0]?.cnt ?? 0))
      .catch(() => 0);

    const appliedNow = Math.max(0, after - before);
    console.log(
      `[db-migrate-test] branch=${resolveDatabaseBranchName()} applied=${appliedNow} total=${after}`
    );
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
