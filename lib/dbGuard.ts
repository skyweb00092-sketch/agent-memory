import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';

let guardPassedLogged = false;

function safeHostname(connectionString: string | undefined): string | null {
  if (!connectionString) return null;
  try {
    return new URL(connectionString).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function readEnvFileMap(filePath: string): Record<string, string> {
  try {
    if (!fs.existsSync(/*turbopackIgnore: true*/ filePath)) return {};
    return dotenv.parse(fs.readFileSync(/*turbopackIgnore: true*/ filePath, 'utf8'));
  } catch {
    return {};
  }
}

export function resolveTestEnvPath(cwd = process.cwd()): string {
  const candidates = [
    path.join(/*turbopackIgnore: true*/ cwd, '.env.memory-v2-test'),
    path.join(/*turbopackIgnore: true*/ cwd, '.env.test'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(/*turbopackIgnore: true*/ p)) return p;
  }
  return candidates[0];
}

export function loadTestEnv(cwd = process.cwd()): void {
  const testEnvPath = resolveTestEnvPath(cwd);
  const parsed = readEnvFileMap(testEnvPath);
  for (const [k, v] of Object.entries(parsed)) {
    if (v === undefined) continue;
    const cur = process.env[k];
    if (cur === undefined) {
      process.env[k] = v;
    } else if (
      k === 'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY' &&
      !/^pk_(?:test|live)_[A-Za-z0-9+/_=-]+$/.test(cur) &&
      /^pk_(?:test|live)_/.test(v)
    ) {
      process.env[k] = v;
    } else if (
      k === 'CLERK_SECRET_KEY' &&
      !/^sk_(?:test|live)_/.test(cur) &&
      /^sk_(?:test|live)_/.test(v)
    ) {
      process.env[k] = v;
    }
  }
}

export function resolveDatabaseBranchName(): string {
  return process.env.NEON_BRANCH || process.env.PG_BRANCH || 'unknown';
}

export function isProductionDatabaseUrl(
  candidateUrl: string | undefined,
  cwd = process.cwd()
): boolean {
  const candidateHost = safeHostname(candidateUrl);
  if (!candidateHost) return true;

  const explicitProdHosts = [
    safeHostname(process.env.PROD_DATABASE_URL),
    safeHostname(process.env.PRODUCTION_DATABASE_URL),
  ].filter(Boolean) as string[];
  if (explicitProdHosts.includes(candidateHost)) {
    return true;
  }

  const testEnv = readEnvFileMap(resolveTestEnvPath(cwd));
  const testEnvHosts = [
    safeHostname(process.env.TEST_DATABASE_URL),
    safeHostname(testEnv.TEST_DATABASE_URL),
    safeHostname(testEnv.DATABASE_URL),
    safeHostname(testEnv.DATABASE_URL_UNPOOLED),
  ].filter(Boolean) as string[];

  const localEnv = readEnvFileMap(path.join(cwd, '.env.local'));
  const localHosts = [
    safeHostname(localEnv.DATABASE_URL),
    safeHostname(localEnv.DATABASE_URL_UNPOOLED),
  ].filter(Boolean) as string[];

  for (const lh of localHosts) {
    if (!testEnvHosts.includes(lh) && candidateHost === lh) {
      return true;
    }
  }

  if (testEnvHosts.length > 0 && !testEnvHosts.includes(candidateHost)) {
    return true;
  }

  return false;
}

export function assertTestDatabaseGuard(opts?: {
  throwError?: boolean;
  silent?: boolean;
  cwd?: string;
}): void {
  const cwd = opts?.cwd ?? process.cwd();
  loadTestEnv(cwd);

  const branch = (process.env.NEON_BRANCH || '').toLowerCase();
  const dbUrl = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
  const pooledUrl = process.env.DATABASE_URL;

  const isProdBranch = branch === 'production' || branch === 'main';
  const isBadUrl =
    isProductionDatabaseUrl(pooledUrl, cwd) || isProductionDatabaseUrl(dbUrl, cwd);

  if (isProdBranch || isBadUrl || (!branch && !process.env.TEST_DATABASE_URL)) {
    if (opts?.throwError) {
      throw new Error('refusing to run against production');
    }
    process.stderr.write('refusing to run against production\n');
    process.exit(1);
  }

  if (!opts?.silent && !guardPassedLogged) {
    guardPassedLogged = true;
    console.log(`[db-guard] branch=${resolveDatabaseBranchName()}`);
  }
}
