import { sql } from 'drizzle-orm';
import { db } from '@/db';
import { checkAndIncrementUsage } from '@/lib/usage';
import { computeLocalEmbedding, LOCAL_EMBEDDING_MODEL } from './embedLocal';

export interface HybridSearchResultItem {
  id: string;
  projectId: string;
  projectName: string;
  kind: string;
  text: string;
  similarity: number;
  is_latest: boolean;
  source_event_ids: string[];
  created_at: string;
}

export class DailyCapExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DailyCapExceededError';
  }
}

export async function hybridSearchMemories(input: {
  userId: string;
  projectId?: string;
  query: string;
  limit?: number;
  minSimilarity?: number;
  maxCharsPerItem?: number;
  skipUsageIncrement?: boolean;
}): Promise<HybridSearchResultItem[]> {
  const cleanQuery = input.query.trim().slice(0, 500);
  if (!cleanQuery) return [];

  if (!input.skipUsageIncrement) {
    const cap = await checkAndIncrementUsage(input.userId, { searches: 1 });
    if (!cap.allowed) {
      throw new DailyCapExceededError(cap.reason ?? 'Daily search cap reached');
    }
  }

  const limit = Math.min(Math.max(1, input.limit ?? 15), 50);
  const queryVec = computeLocalEmbedding(cleanQuery);
  const vecLiteral = `[${queryVec.join(',')}]`;

  const codeTokens = Array.from(
    new Set(
      (cleanQuery.match(/\b[A-Za-z]{2,12}[_-]\d+[A-Za-z0-9_-]*\b/g) ?? []).map((t) =>
        t.toLowerCase()
      )
    )
  );
  const firstCodeLike = codeTokens[0] ? `%${codeTokens[0]}%` : null;

  const projectFilterFts = input.projectId
    ? sql`AND m.project_id = ${input.projectId}`
    : sql``;

  // 1. Postgres FTS + exact code match top-50
  const ftsRes = await db.execute(sql`
    SELECT
      m.id,
      m.project_id AS "projectId",
      p.name AS "projectName",
      m.kind,
      m.text,
      m.is_latest AS "isLatest",
      m.created_at AS "createdAt",
      (
        ts_rank_cd(to_tsvector('english', m.text), websearch_to_tsquery('english', ${cleanQuery}))
        + CASE WHEN ${firstCodeLike}::text IS NOT NULL AND LOWER(m.text) LIKE ${firstCodeLike} THEN 2.5 ELSE 0 END
      ) AS fts_score
    FROM memories m
    INNER JOIN projects p ON p.id = m.project_id
    WHERE m.user_id = ${input.userId}
      AND m.is_latest = true
      AND m.is_forgotten = false
      ${projectFilterFts}
      AND (
        to_tsvector('english', m.text) @@ websearch_to_tsquery('english', ${cleanQuery})
        OR (${firstCodeLike}::text IS NOT NULL AND LOWER(m.text) LIKE ${firstCodeLike})
        OR LOWER(m.text) LIKE ${`%${cleanQuery.toLowerCase().slice(0, 64)}%`}
      )
    ORDER BY fts_score DESC, m.occurred_at DESC
    LIMIT 50
  `);

  // 2. pgvector HNSW cosine similarity top-50
  const vecRes = await db.execute(sql`
    SELECT
      m.id,
      m.project_id AS "projectId",
      p.name AS "projectName",
      m.kind,
      m.text,
      m.is_latest AS "isLatest",
      m.created_at AS "createdAt",
      GREATEST(0, 1 - (m.embedding <=> ${vecLiteral}::vector)) AS cosine_sim
    FROM memories m
    INNER JOIN projects p ON p.id = m.project_id
    WHERE m.user_id = ${input.userId}
      AND m.is_latest = true
      AND m.is_forgotten = false
      AND m.embedding IS NOT NULL
      AND (m.embedding_model = ${LOCAL_EMBEDDING_MODEL} OR m.embedding_model IS NULL)
      ${projectFilterFts}
    ORDER BY m.embedding <=> ${vecLiteral}::vector ASC
    LIMIT 50
  `);

  interface AccEntry {
    id: string;
    projectId: string;
    projectName: string;
    kind: string;
    text: string;
    is_latest: boolean;
    created_at: string;
    rrfScore: number;
    cosineSim: number;
    exactBoost: number;
  }

  const combined = new Map<string, AccEntry>();

  const ftsRows = (ftsRes.rows ?? []) as Array<{
    id: string;
    projectId: string;
    projectName: string;
    kind: string;
    text: string;
    isLatest: boolean;
    createdAt: Date | string;
    fts_score: number;
  }>;

  ftsRows.forEach((row, idx) => {
    const rank = idx + 1;
    const lowerText = row.text.toLowerCase();
    const hasExactCode = codeTokens.some((ct) => lowerText.includes(ct));
    const entry: AccEntry = {
      id: row.id,
      projectId: row.projectId,
      projectName: row.projectName,
      kind: row.kind,
      text: row.text,
      is_latest: Boolean(row.isLatest),
      created_at:
        row.createdAt instanceof Date
          ? row.createdAt.toISOString()
          : new Date(row.createdAt).toISOString(),
      rrfScore: 1 / (60 + rank),
      cosineSim: 0,
      exactBoost: hasExactCode ? 0.25 : 0,
    };
    combined.set(row.id, entry);
  });

  const vecRows = (vecRes.rows ?? []) as Array<{
    id: string;
    projectId: string;
    projectName: string;
    kind: string;
    text: string;
    isLatest: boolean;
    createdAt: Date | string;
    cosine_sim: number;
  }>;

  vecRows.forEach((row, idx) => {
    const rank = idx + 1;
    const sim = Number(row.cosine_sim ?? 0);
    const existing = combined.get(row.id);
    if (existing) {
      existing.rrfScore += 1 / (60 + rank);
      existing.cosineSim = Math.max(existing.cosineSim, sim);
    } else {
      const lowerText = row.text.toLowerCase();
      const hasExactCode = codeTokens.some((ct) => lowerText.includes(ct));
      combined.set(row.id, {
        id: row.id,
        projectId: row.projectId,
        projectName: row.projectName,
        kind: row.kind,
        text: row.text,
        is_latest: Boolean(row.isLatest),
        created_at:
          row.createdAt instanceof Date
            ? row.createdAt.toISOString()
            : new Date(row.createdAt).toISOString(),
        rrfScore: 1 / (60 + rank),
        cosineSim: sim,
        exactBoost: hasExactCode ? 0.25 : 0,
      });
    }
  });

  const maxTheoreticalRrf = 2 / 61;
  const minSim = input.minSimilarity ?? 0;

  const ranked = Array.from(combined.values())
    .map((e) => {
      const rrfNorm = Math.min(1, e.rrfScore / maxTheoreticalRrf);
      const similarity = Math.min(
        1,
        Number(
          Math.max(e.cosineSim, rrfNorm * 0.95 + e.exactBoost).toFixed(4)
        )
      );
      return {
        ...e,
        similarity,
        sortKey: e.rrfScore + e.cosineSim * 0.02 + e.exactBoost,
      };
    })
    .filter((e) => e.similarity >= minSim)
    .sort((a, b) => b.sortKey - a.sortKey)
    .slice(0, limit);

  if (ranked.length === 0) return [];

  const memIds = ranked.map((r) => r.id);
  const srcRes = await db.execute(sql`
    SELECT memory_id AS "memoryId", event_id AS "eventId"
    FROM memory_sources
    WHERE memory_id IN (${sql.join(memIds.map((id) => sql`${id}`), sql`, `)})
  `);

  const sourcesByMem = new Map<string, string[]>();
  for (const row of (srcRes.rows ?? []) as Array<{ memoryId: string; eventId: string }>) {
    const arr = sourcesByMem.get(row.memoryId) ?? [];
    arr.push(row.eventId);
    sourcesByMem.set(row.memoryId, arr);
  }

  const maxChars = input.maxCharsPerItem ?? 400;
  return ranked.map((item) => ({
    id: item.id,
    projectId: item.projectId,
    projectName: item.projectName,
    kind: item.kind,
    text: item.text.length > maxChars ? `${item.text.slice(0, maxChars - 1)}…` : item.text,
    similarity: item.similarity,
    is_latest: item.is_latest,
    source_event_ids: sourcesByMem.get(item.id) ?? [],
    created_at: item.created_at,
  }));
}
