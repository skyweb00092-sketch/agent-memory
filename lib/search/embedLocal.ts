export const LOCAL_EMBEDDING_MODEL = 'local-semantic-384-v1';
export const EMBEDDING_DIMS = 384;

const CONCEPT_GROUPS: Array<{ id: number; weight: number; terms: string[] }> = [
  { id: 0, weight: 2.4, terms: ['orm', 'drizzle', 'prisma', 'typeorm', 'sequelize', 'schema', 'migration', 'migrate', 'drizzlekit', 'generate', 'push'] },
  { id: 1, weight: 2.0, terms: ['database', 'db', 'postgres', 'postgresql', 'pg', 'neon', 'branch', 'sql', 'table', 'pool', 'pgvector', 'hnsw', 'vector'] },
  { id: 2, weight: 2.2, terms: ['auth', 'authentication', 'oauth', 'clerk', 'pkce', 'token', 'bearer', 'jwt', 'scope', 'issuer', 'audience', 'device', 'login', 'credentials'] },
  { id: 3, weight: 2.0, terms: ['capture', 'collector', 'amc', 'hook', 'hooks', 'antigravity', 'agy', 'codex', 'claude', 'cursor', 'transcript', 'rollout', 'spool', 'watcher', 'subagent'] },
  { id: 4, weight: 2.0, terms: ['board', 'task', 'tasks', 'workflow', 'triage', 'backlog', 'todo', 'progress', 'blocked', 'done', 'canceled', 'linear', 'plane', 'identifier', 'priority', 'dependency'] },
  { id: 5, weight: 2.2, terms: ['redact', 'redaction', 'secret', 'secrets', 'private', 'password', 'apikey', 'env', 'ignore', 'mask'] },
  { id: 6, weight: 2.0, terms: ['git', 'commit', 'commits', 'remote', 'merge', 'fixes', 'closes', 'resolves', 'refs', 'skip', 'repository', 'repo'] },
  { id: 7, weight: 2.0, terms: ['memory', 'memories', 'recall', 'search', 'hybrid', 'fts', 'rrf', 'profile', 'summary', 'stopped', 'consolidation', 'version', 'chain'] },
  { id: 8, weight: 2.0, terms: ['deploy', 'vercel', 'preview', 'production', 'prod', 'build', 'lint', 'turbopack', 'next', 'nextjs', 'sse', 'stream'] },
  { id: 9, weight: 2.1, terms: ['error', 'err', 'fail', 'failed', 'failing', 'timeout', 'rate', 'limit', '429', '401', '403', '421', '500', 'crash', 'idle', 'bug', 'fix'] },
  { id: 10, weight: 2.0, terms: ['test', 'tests', 'vitest', 'fixture', 'verify', 'mobile', 'guard', 'check', 'eval', 'recall'] },
  { id: 11, weight: 2.2, terms: ['npm', 'pnpm', 'yarn', 'bun', 'node', 'package', 'install', 'script', 'cli'] },
  { id: 12, weight: 2.0, terms: ['port', 'localhost', 'http', 'https', 'url', 'endpoint', 'api', 'route', 'webhook'] },
  { id: 13, weight: 2.0, terms: ['privacy', 'export', 'ndjson', 'delete', 'retention', 'prune', 'archive', 'days', 'audit'] },
  { id: 14, weight: 2.0, terms: ['devbox', 'boxes', 'linux', 'headless', 'phone', 'remote', 'machine', 'device'] },
  { id: 15, weight: 2.0, terms: ['advisory', 'lock', 'seq', 'sequence', 'idempotency', 'cursor', 'offset', 'generation', 'consumer', 'replay'] },
];

const TERM_TO_CONCEPTS = new Map<string, Array<{ id: number; weight: number }>>();
for (const group of CONCEPT_GROUPS) {
  for (const term of group.terms) {
    const list = TERM_TO_CONCEPTS.get(term) ?? [];
    list.push({ id: group.id, weight: group.weight });
    TERM_TO_CONCEPTS.set(term, list);
  }
}

function fnv1a32(str: string, seed = 2166136261): number {
  let hash = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash;
}

export function tokenizeForEmbedding(text: string): string[] {
  const lower = text.toLowerCase();
  const rawTokens = lower.match(/[a-z0-9_.-]{2,}/g) ?? [];
  const tokens: string[] = [];
  for (const tok of rawTokens) {
    tokens.push(tok);
    if (tok.includes('-') || tok.includes('_') || tok.includes('.')) {
      for (const part of tok.split(/[_.-]+/)) {
        if (part.length >= 2) tokens.push(part);
      }
      tokens.push(tok.replace(/[_.-]+/g, ''));
    }
  }
  return tokens;
}

export function computeLocalEmbedding(text: string): number[] {
  const vec = new Float64Array(EMBEDDING_DIMS);
  const tokens = tokenizeForEmbedding(text);
  if (tokens.length === 0) {
    vec[0] = 1;
    return Array.from(vec);
  }

  // 0..255: weighted unigram + character 3-gram hashing
  for (const tok of tokens) {
    const h = fnv1a32(tok);
    const idx = h % 256;
    const sign = (h & 256) === 0 ? 1 : -1;
    const boost = tok.length >= 5 ? 1.25 : 1.0;
    vec[idx] += sign * boost;

    if (tok.length >= 4) {
      for (let i = 0; i <= tok.length - 3; i++) {
        const tri = tok.slice(i, i + 3);
        const th = fnv1a32(tri, 3735928559);
        vec[th % 256] += ((th & 256) === 0 ? 1 : -1) * 0.25;
      }
    }

    // 320..383: curated concept buckets for semantic matching without external APIs
    const concepts = TERM_TO_CONCEPTS.get(tok);
    if (concepts) {
      for (const c of concepts) {
        const dim = 320 + (c.id % 64);
        vec[dim] += c.weight;
      }
    }
  }

  // 256..319: word bigrams
  for (let i = 0; i < tokens.length - 1; i++) {
    const bigram = `${tokens[i]}_${tokens[i + 1]}`;
    const bh = fnv1a32(bigram, 1469598103);
    const idx = 256 + (bh % 64);
    vec[idx] += ((bh & 128) === 0 ? 1 : -1) * 1.1;
  }

  // L2 normalize to unit length
  let normSq = 0;
  for (let i = 0; i < EMBEDDING_DIMS; i++) {
    normSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(normSq) || 1;
  const out = new Array<number>(EMBEDDING_DIMS);
  for (let i = 0; i < EMBEDDING_DIMS; i++) {
    out[i] = Number((vec[i] / norm).toFixed(6));
  }
  return out;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

export function normalizeEmbeddingInput(
  raw: unknown
): { vector: number[]; model: string } | null {
  if (!Array.isArray(raw) || raw.length !== EMBEDDING_DIMS) return null;
  const nums: number[] = [];
  for (const x of raw) {
    if (typeof x !== 'number' || !Number.isFinite(x)) return null;
    nums.push(x);
  }
  return { vector: nums, model: LOCAL_EMBEDDING_MODEL };
}
