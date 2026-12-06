import { logCollectorEvent, readConfig, readCredentials, writeConfig } from './config';
import { commitCursor } from './cursor';
import {
  enqueueSpoolBatch,
  listSpoolBatches,
  removeSpoolFile,
  type SpoolBatch,
} from './spool';

export function buildCaptureHeaders(token: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };
  const bypass =
    process.env.VERCEL_PROTECTION_BYPASS_SECRET || process.env.AMC_BYPASS_SECRET;
  if (bypass) {
    headers['x-vercel-protection-bypass'] = bypass;
  }
  return headers;
}

export async function postBatchOrSpool(
  batch: SpoolBatch['payload'],
  opts?: { overrideUrl?: string; spoolOnly?: boolean }
): Promise<{ ok: boolean; spooled: boolean; status: number; projectId?: string; message?: string }> {
  const creds = readCredentials();
  const cfg = readConfig();
  const targetUrl = opts?.overrideUrl || process.env.AMC_BASE_URL || creds?.serverUrl || cfg.serverUrl;

  if (opts?.spoolOnly || !targetUrl || !creds?.token) {
    enqueueSpoolBatch(batch);
    return {
      ok: true,
      spooled: true,
      status: 0,
      message: 'Queued in local spool (offline or spool-only hook)',
    };
  }

  const endpoint = `${targetUrl.replace(/\/$/, '')}/api/capture`;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: buildCaptureHeaders(creds.token),
      body: JSON.stringify({
        projectName: batch.projectName,
        repoUrl: batch.repoUrl,
        localPathHint: batch.localPathHint,
        defaultBranch: batch.defaultBranch,
        deviceId: batch.deviceId ?? creds.deviceId,
        deviceName: batch.deviceName ?? creds.deviceName,
        events: batch.events,
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (res.ok) {
      const json = (await res.json().catch(() => ({}))) as { projectId?: string };
      if (batch.cursorCommit) {
        commitCursor(
          batch.cursorCommit.sourceTool,
          batch.cursorCommit.sessionId,
          batch.cursorCommit.destinationKey,
          batch.cursorCommit.state
        );
      }
      writeConfig({
        ...cfg,
        serverUrl: targetUrl,
        lastEventSentAt: new Date().toISOString(),
      });
      logCollectorEvent(`capture uploaded count=${batch.events.length} status=${res.status}`);
      return {
        ok: true,
        spooled: false,
        status: res.status,
        projectId: json.projectId,
      };
    }

    if (res.status === 401 || res.status === 403) {
      logCollectorEvent(`capture rejected status=${res.status}`);
      return {
        ok: false,
        spooled: false,
        status: res.status,
        message: 'Token revoked or unauthorized',
      };
    }

    enqueueSpoolBatch(batch);
    return {
      ok: false,
      spooled: true,
      status: res.status,
      message: `Server returned ${res.status}; queued in spool`,
    };
  } catch (err) {
    enqueueSpoolBatch(batch);
    logCollectorEvent(
      `capture unreachable error=${err instanceof Error ? err.message : 'network'}`
    );
    return {
      ok: false,
      spooled: true,
      status: 0,
      message: 'Server unreachable; queued in local spool',
    };
  }
}

export async function drainSpool(opts?: { overrideUrl?: string }): Promise<{
  sentBatches: number;
  sentEvents: number;
  remainingSpoolFiles: number;
  revoked: boolean;
}> {
  const creds = readCredentials();
  const cfg = readConfig();
  const targetUrl =
    opts?.overrideUrl || process.env.AMC_BASE_URL || creds?.serverUrl || cfg.serverUrl;

  if (!targetUrl || !creds?.token) {
    return {
      sentBatches: 0,
      sentEvents: 0,
      remainingSpoolFiles: listSpoolBatches().length,
      revoked: false,
    };
  }

  const endpoint = `${targetUrl.replace(/\/$/, '')}/api/capture`;
  const batches = listSpoolBatches();
  let sentBatches = 0;
  let sentEvents = 0;

  for (const item of batches) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5_000);
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: buildCaptureHeaders(creds.token),
        body: JSON.stringify({
          projectName: item.payload.projectName,
          repoUrl: item.payload.repoUrl,
          localPathHint: item.payload.localPathHint,
          defaultBranch: item.payload.defaultBranch,
          deviceId: item.payload.deviceId ?? creds.deviceId,
          deviceName: item.payload.deviceName ?? creds.deviceName,
          events: item.payload.events,
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (res.ok) {
        if (item.payload.cursorCommit) {
          commitCursor(
            item.payload.cursorCommit.sourceTool,
            item.payload.cursorCommit.sessionId,
            item.payload.cursorCommit.destinationKey,
            item.payload.cursorCommit.state
          );
        }
        removeSpoolFile(item.filePath);
        sentBatches += 1;
        sentEvents += item.payload.events.length;
        writeConfig({
          ...cfg,
          serverUrl: targetUrl,
          lastEventSentAt: new Date().toISOString(),
        });
      } else if (res.status === 401 || res.status === 403) {
        return {
          sentBatches,
          sentEvents,
          remainingSpoolFiles: listSpoolBatches().length,
          revoked: true,
        };
      } else {
        break;
      }
    } catch {
      break;
    }
  }

  return {
    sentBatches,
    sentEvents,
    remainingSpoolFiles: listSpoolBatches().length,
    revoked: false,
  };
}
