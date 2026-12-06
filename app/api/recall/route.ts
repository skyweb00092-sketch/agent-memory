import { NextResponse } from 'next/server';
import { authenticateRequestOrClerk } from '@/lib/authToken';
import { recordDiagnosticEvent } from '@/lib/diagnostics';
import { DailyCapExceededError, hybridSearchMemories } from '@/lib/search/hybrid';
import { buildSessionStartContext } from '@/lib/workspace';

export async function POST(req: Request) {
  const startedAt = performance.now();
  const authResult = await authenticateRequestOrClerk(req, 'mcp:read');
  if (!authResult.ok) {
    return NextResponse.json({ error: authResult.error }, { status: authResult.status });
  }

  const body = (await req.json().catch(() => ({}))) as {
    mode?: 'session_start' | 'prompt';
    project?: string;
    workspacePath?: string;
    query?: string;
    limit?: number;
    minSimilarity?: number;
  };

  if (body.mode === 'session_start') {
    const ctx = await buildSessionStartContext({
      userId: authResult.userId,
      project: body.project,
      workspacePath: body.workspacePath,
    });

    await recordDiagnosticEvent({
      operation: 'recall.session_start',
      connectionId: authResult.connectionId ?? null,
      status: 'ok',
      durationMs: performance.now() - startedAt,
    }).catch(() => undefined);

    return NextResponse.json(ctx);
  }

  const query = typeof body.query === 'string' ? body.query.trim().slice(0, 500) : '';
  if (!query || query.length < 12 || /^[\/!#]/.test(query)) {
    return NextResponse.json({ skipped: true, results: [] });
  }

  try {
    const results = await hybridSearchMemories({
      userId: authResult.userId,
      projectId: body.project,
      query,
      limit: Math.min(15, body.limit ?? 15),
      minSimilarity: typeof body.minSimilarity === 'number' ? body.minSimilarity : 0.55,
      maxCharsPerItem: 300,
    });

    await recordDiagnosticEvent({
      operation: 'recall.prompt',
      connectionId: authResult.connectionId ?? null,
      status: 'ok',
      durationMs: performance.now() - startedAt,
    }).catch(() => undefined);

    return NextResponse.json({ skipped: false, results });
  } catch (err) {
    if (err instanceof DailyCapExceededError) {
      await recordDiagnosticEvent({
        operation: 'recall.prompt',
        connectionId: authResult.connectionId ?? null,
        status: 'rate_limited',
        durationMs: performance.now() - startedAt,
      }).catch(() => undefined);
      return NextResponse.json({ error: err.message }, { status: 429 });
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Recall failed' },
      { status: 500 }
    );
  }
}
