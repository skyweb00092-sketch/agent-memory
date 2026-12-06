import { and, eq, sql } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import { db } from '@/db';
import { projects, sessionEvents } from '@/db/schema';
import { authenticateRequestOrClerk } from '@/lib/authToken';

export async function GET(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id: projectId } = await context.params;

  const authHeader = req.headers.get('authorization');
  const url = new URL(req.url);
  const queryToken = url.searchParams.get('token');
  const effectiveReq =
    !authHeader && queryToken
      ? new Request(req.url, {
          headers: { authorization: `Bearer ${queryToken}` },
        })
      : req;

  let userId: string | null = null;
  if (effectiveReq.headers.get('authorization')) {
    const a = await authenticateRequestOrClerk(effectiveReq, 'mcp:read');
    if (!a.ok) {
      return NextResponse.json({ error: a.error }, { status: a.status });
    }
    userId = a.userId;
  } else {
    const a = await authenticateRequestOrClerk(req, 'mcp:read');
    if (a.ok) {
      userId = a.userId;
    } else {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
  }

  const [proj] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.userId, userId)))
    .limit(1);

  if (!proj) {
    return NextResponse.json({ error: 'Project not found' }, { status: 404 });
  }

  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      let lastSeq = -1;
      let closed = false;
      const startedAt = Date.now();
      const MAX_STREAM_MS = 45_000;

      const cleanup = () => {
        closed = true;
      };
      req.signal.addEventListener('abort', cleanup);

      const getLatestSeq = async () => {
        const [row] = await db
          .select({ maxSeq: sql<number>`COALESCE(MAX(${sessionEvents.seq}), 0)::bigint` })
          .from(sessionEvents)
          .where(eq(sessionEvents.projectId, projectId));
        return Number(row?.maxSeq ?? 0);
      };

      try {
        lastSeq = await getLatestSeq();
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ seq: lastSeq })}\n\n`));

        while (!closed && Date.now() - startedAt < MAX_STREAM_MS) {
          await new Promise((r) => setTimeout(r, 350));
          if (closed) break;
          const currentSeq = await getLatestSeq();
          if (currentSeq > lastSeq) {
            lastSeq = currentSeq;
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({ seq: currentSeq })}\n\n`)
            );
          }
        }
      } catch {
        // Ignore stream close errors
      } finally {
        req.signal.removeEventListener('abort', cleanup);
        try {
          controller.close();
        } catch {
          // already closed
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    },
  });
}
