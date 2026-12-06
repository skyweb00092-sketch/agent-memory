import { waitUntil } from '@vercel/functions';
import { NextResponse } from 'next/server';
import { authenticateCaptureBearer } from '@/lib/authToken';
import { drainAllConsumers } from '@/lib/consumers';
import { recordDiagnosticEvent } from '@/lib/diagnostics';
import { insertEvents } from '@/lib/events/bus';
import { checkAndIncrementUsage } from '@/lib/usage';

export interface CaptureRequestBody {
  projectId?: string;
  projectName?: string;
  repoUrl?: string | null;
  localPathHint?: string | null;
  defaultBranch?: string | null;
  deviceId?: string | null;
  deviceName?: string | null;
  events?: Array<Record<string, unknown>>;
}

export async function handleCapturePost(req: Request): Promise<NextResponse> {
  const startedAt = performance.now();
  const authResult = await authenticateCaptureBearer(
    req.headers.get('authorization'),
    'capture:write'
  );

  if (!authResult.ok) {
    await recordDiagnosticEvent({
      operation: 'capture.ingest',
      connectionId: authResult.connectionId ?? null,
      status: authResult.reason,
      durationMs: performance.now() - startedAt,
    }).catch(() => undefined);

    return NextResponse.json(
      {
        error:
          authResult.reason === 'revoked'
            ? 'Collector connection revoked'
            : authResult.reason === 'forbidden'
              ? 'Insufficient token scope (capture:write required)'
              : 'Unauthorized collector token',
      },
      { status: authResult.reason === 'forbidden' ? 403 : 401 }
    );
  }

  let rawBodyText = '';
  try {
    rawBodyText = await req.text();
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }

  const byteLen = Buffer.byteLength(rawBodyText, 'utf8');
  let body: CaptureRequestBody;
  try {
    body = JSON.parse(rawBodyText) as CaptureRequestBody;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const events = Array.isArray(body.events) ? body.events : [];
  if (events.length === 0) {
    return NextResponse.json({
      ok: true,
      accepted: 0,
      stored: 0,
      deduplicated: 0,
      droppedPrivate: 0,
    });
  }

  const usage = await checkAndIncrementUsage(authResult.userId, {
    events: events.length,
    bytes: byteLen,
  });

  if (!usage.allowed) {
    await recordDiagnosticEvent({
      operation: 'capture.ingest',
      connectionId: authResult.connectionId,
      status: 'rate_limited',
      durationMs: performance.now() - startedAt,
    }).catch(() => undefined);

    return NextResponse.json(
      {
        error: usage.reason ?? 'Daily capture quota exceeded',
        usage,
      },
      { status: 429 }
    );
  }

  const ingestResult = await insertEvents({
    userId: authResult.userId,
    projectId: body.projectId,
    projectName: body.projectName,
    repoUrl: body.repoUrl,
    localPathHint: body.localPathHint,
    defaultBranch: body.defaultBranch,
    deviceId: body.deviceId ?? authResult.deviceId,
    deviceName: body.deviceName,
    events,
  });

  if (ingestResult.captureDisabled) {
    await recordDiagnosticEvent({
      operation: 'capture.ingest',
      connectionId: authResult.connectionId,
      status: 'ok',
      durationMs: performance.now() - startedAt,
    }).catch(() => undefined);

    return NextResponse.json(
      {
        ok: true,
        projectId: ingestResult.project.id,
        captureEnabled: false,
        accepted: 0,
        stored: 0,
        deduplicated: 0,
        droppedPrivate: ingestResult.droppedPrivateCount,
      },
      { status: 202 }
    );
  }

  const drainPromise = drainAllConsumers(ingestResult.project.id);
  try {
    waitUntil(drainPromise.catch(() => undefined));
  } catch {
    // Running outside Vercel request context (e.g., tests/local scripts)
  }
  await drainPromise;

  await recordDiagnosticEvent({
    operation: 'capture.ingest',
    connectionId: authResult.connectionId,
    status:
      ingestResult.inserted.length === 0 && ingestResult.deduplicatedCount > 0
        ? 'deduplicated'
        : 'ok',
    durationMs: performance.now() - startedAt,
  }).catch(() => undefined);

  return NextResponse.json({
    ok: true,
    projectId: ingestResult.project.id,
    projectName: ingestResult.project.name,
    captureEnabled: true,
    accepted: events.length,
    stored: ingestResult.inserted.length,
    deduplicated: ingestResult.deduplicatedCount,
    droppedPrivate: ingestResult.droppedPrivateCount,
    redactionCounts: ingestResult.redactionCounts,
  });
}
