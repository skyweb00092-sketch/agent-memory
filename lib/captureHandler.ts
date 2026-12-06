import { createHash, randomUUID } from 'node:crypto';
import { createClerkClient, auth } from '@clerk/nextjs/server';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { isClerkAuthInfo, toClerkAuthInfo } from '@clerk/mcp-tools/next';
import { recordDiagnosticEvent } from '@/lib/diagnostics';
import { resolveClerkIssuerUrl, resolveMcpResourceUrls } from '@/lib/mcp';
import {
  authenticateAgentHeader,
  checkCaptureRateLimit,
  ensureOAuthConnectionActive,
  ingestCaptureBatch,
} from '@/lib/workspace';

const captureEventSchema = z.object({
  eventType: z.enum([
    'prompt',
    'tool_use',
    'file_edit',
    'command',
    'error',
    'commit',
    'session_end',
    'note',
  ]),
  content: z.string().max(10000),
  filePath: z.string().max(1000).nullable().optional(),
  importance: z.number().int().min(0).max(100).optional(),
  dedupeKey: z.string().min(1).max(500),
  createdAt: z.string().optional(),
});

const captureBatchSchema = z.object({
  source: z.enum(['claude_code', 'codex', 'git', 'manual']),
  sessionId: z.string().min(1).max(200),
  startedAt: z.string().optional(),
  endedAt: z.string().optional(),
  sessionEnded: z.boolean().optional(),
  project: z
    .object({
      name: z.string().max(200).optional(),
      repoUrl: z.string().max(500).nullable().optional(),
      localPathHint: z.string().max(500).nullable().optional(),
    })
    .optional(),
  events: z.array(captureEventSchema).max(200),
});

const captureRequestSchema = z.union([
  captureBatchSchema,
  z.object({
    batches: z.array(captureBatchSchema).min(1).max(25),
  }),
]);

async function authenticateCaptureRequest(req: Request): Promise<
  | { ok: true; userId: string; connectionId: string }
  | { ok: false; status: 401 | 403; error: string; connectionId?: string }
> {
  const authHeader = req.headers.get('authorization') ?? undefined;

  if (authHeader?.startsWith('Bearer ')) {
    // 1. Check collector / agent_connections bearer token
    const localAuth = await authenticateAgentHeader(authHeader);
    if (localAuth.ok) {
      return { ok: true, userId: localAuth.userId, connectionId: localAuth.connectionId };
    }
    if (localAuth.reason === 'revoked') {
      return {
        ok: false,
        status: 403,
        error: 'revoked',
        connectionId: localAuth.connectionId,
      };
    }

    // 2. Fallback: Clerk OAuth access token (same audience & revocation guarantees as /mcp)
    const secretKey = process.env.CLERK_SECRET_KEY;
    const publishableKey = process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
    if (secretKey && publishableKey) {
      try {
        const clerk = createClerkClient({ secretKey, publishableKey });
        const expectedAudience = resolveMcpResourceUrls();
        const requestState = await clerk.authenticateRequest(req, {
          acceptsToken: 'oauth_token',
          audience: expectedAudience,
        });
        if (requestState.isAuthenticated) {
          const authInfo = toClerkAuthInfo(requestState.toAuth(), requestState.token);
          if (isClerkAuthInfo(authInfo)) {
            const expectedIssuer = resolveClerkIssuerUrl(publishableKey);
            const verifiedIssuer = (authInfo.extra as { auth?: { iss?: string } })?.auth?.iss;
            if (
              !expectedIssuer ||
              typeof verifiedIssuer !== 'string' ||
              verifiedIssuer.replace(/\/$/, '') === expectedIssuer
            ) {
              const conn = await ensureOAuthConnectionActive(
                authInfo.extra.userId,
                authInfo.clientId || 'oauth-capture'
              );
              if (!conn.allowed) {
                return {
                  ok: false,
                  status: 403,
                  error: 'revoked',
                  connectionId: conn.connectionId,
                };
              }
              return { ok: true, userId: authInfo.extra.userId, connectionId: conn.connectionId };
            }
          }
        }
      } catch {
        // Fall through to unauthorized
      }
    }

    return { ok: false, status: 401, error: 'Unauthorized' };
  }

  // 3. Clerk dashboard session fallback
  try {
    const { userId } = await auth();
    if (userId) {
      const sessionConn = `conn-web-${createHash('sha256').update(userId).digest('hex').slice(0, 8)}`;
      return { ok: true, userId, connectionId: sessionConn };
    }
  } catch {
    // Outside request context (e.g. unit test without Next headers), treat as unauthenticated
  }

  return { ok: false, status: 401, error: 'Unauthorized' };
}

export async function handleCapturePost(
  req: Request,
  deps?: {
    authenticate?: typeof authenticateCaptureRequest;
  }
) {
  const requestId = randomUUID();
  const startedAt = performance.now();
  const authenticate = deps?.authenticate ?? authenticateCaptureRequest;

  const authResult = await authenticate(req);
  if (!authResult.ok) {
    await recordDiagnosticEvent({
      requestId,
      operation: 'api:capture',
      connectionId: authResult.connectionId,
      status: authResult.error === 'revoked' ? 'revoked' : 'unauthorized',
      durationMs: performance.now() - startedAt,
    }).catch(() => undefined);

    return NextResponse.json(
      {
        error: authResult.error,
        message:
          authResult.error === 'revoked'
            ? 'Connection has been revoked in Agent Memory.'
            : 'Authentication required to upload captures.',
      },
      { status: authResult.status }
    );
  }

  const rateLimit = await checkCaptureRateLimit(authResult.connectionId);
  if (!rateLimit.allowed) {
    await recordDiagnosticEvent({
      requestId,
      operation: 'api:capture',
      connectionId: authResult.connectionId,
      status: 'rate_limited',
      durationMs: performance.now() - startedAt,
    }).catch(() => undefined);

    return NextResponse.json(
      {
        error: 'rate_limited',
        message: `Rate limit exceeded (${rateLimit.limit} requests/minute).`,
        retryAfterSeconds: rateLimit.retryAfterSeconds,
      },
      {
        status: 429,
        headers: {
          'Retry-After': String(rateLimit.retryAfterSeconds),
        },
      }
    );
  }

  let rawJson: unknown;
  try {
    rawJson = await req.json();
  } catch {
    await recordDiagnosticEvent({
      requestId,
      operation: 'api:capture',
      connectionId: authResult.connectionId,
      status: 'invalid_request',
      durationMs: performance.now() - startedAt,
    }).catch(() => undefined);
    return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 });
  }

  const parsed = captureRequestSchema.safeParse(rawJson);
  if (!parsed.success) {
    await recordDiagnosticEvent({
      requestId,
      operation: 'api:capture',
      connectionId: authResult.connectionId,
      status: 'invalid_request',
      durationMs: performance.now() - startedAt,
    }).catch(() => undefined);
    return NextResponse.json(
      { error: 'invalid_request', details: parsed.error.issues.slice(0, 5) },
      { status: 400 }
    );
  }

  const batches = 'batches' in parsed.data ? parsed.data.batches : [parsed.data];

  try {
    const results = [];
    for (const batch of batches) {
      const res = await ingestCaptureBatch(authResult.userId, batch);
      results.push(res);
    }

    const totalInserted = results.reduce((acc, r) => acc + r.inserted, 0);
    const totalMerged = results.reduce((acc, r) => acc + r.merged, 0);
    const totalDeduplicated = results.reduce((acc, r) => acc + r.deduplicated, 0);

    await recordDiagnosticEvent({
      requestId,
      operation: 'api:capture',
      connectionId: authResult.connectionId,
      status: totalInserted === 0 && totalDeduplicated > 0 ? 'deduplicated' : 'ok',
      durationMs: performance.now() - startedAt,
    }).catch(() => undefined);

    return NextResponse.json({
      ok: true,
      inserted: totalInserted,
      merged: totalMerged,
      deduplicated: totalDeduplicated,
      batches: results,
    });
  } catch (err) {
    await recordDiagnosticEvent({
      requestId,
      operation: 'api:capture',
      connectionId: authResult.connectionId,
      status: 'internal_error',
      durationMs: performance.now() - startedAt,
    }).catch(() => undefined);

    return NextResponse.json(
      {
        error: 'internal_error',
        message: err instanceof Error ? err.message : 'Failed to ingest captures',
      },
      { status: 500 }
    );
  }
}
