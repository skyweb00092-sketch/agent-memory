import { attachDatabasePool } from '@vercel/functions';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema';

const globalForDb = globalThis as unknown as {
  neonPool?: Pool;
};

function getConnectionString(): string {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error('DATABASE_URL environment variable is not configured.');
  }
  return url;
}

export function getPool(): Pool {
  if (!globalForDb.neonPool) {
    globalForDb.neonPool = new Pool({
      connectionString: getConnectionString(),
      max: 10,
      idleTimeoutMillis: 20_000,
    });
    attachDatabasePool(globalForDb.neonPool);
  }
  return globalForDb.neonPool;
}

export const db = drizzle(getPool(), { schema });
