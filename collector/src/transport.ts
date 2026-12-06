import {
  enqueueBatch,
  readQueuedBatches,
  replaceQueuedBatches,
  saveState,
  type CollectorConfig,
  type CollectorState,
  type QueuedCaptureBatch,
} from './config.js';

export interface SendResult {
  sent: boolean;
  queued: boolean;
  revoked: boolean;
  rateLimited?: boolean;
  error?: string;
}

async function postCaptureBatch(
  config: CollectorConfig,
  batches: QueuedCaptureBatch[],
  timeoutMs: number
): Promise<{ status: number; revoked: boolean; rateLimited: boolean; error?: string }> {
  if (!config.serverUrl || !config.token) {
    return { status: 0, revoked: false, rateLimited: false, error: 'Not signed in' };
  }
  const url = `${config.serverUrl.replace(/\/+$/, '')}/api/capture`;
  const body = batches.length === 1 ? JSON.stringify(batches[0]) : JSON.stringify({ batches });

  const bypassSecret = process.env.VERCEL_PROTECTION_BYPASS_SECRET;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.token}`,
        ...(bypassSecret ? { 'x-vercel-protection-bypass': bypassSecret } : {}),
      },
      body,
      signal: controller.signal,
    });
    const text = await res.text();
    if (res.ok) {
      return { status: res.status, revoked: false, rateLimited: false };
    }
    const lower = text.toLowerCase();
    if (res.status === 403 || (res.status === 401 && lower.includes('revoked')) || lower.includes('"revoked"')) {
      return { status: res.status, revoked: true, rateLimited: false, error: 'Connection revoked on dashboard' };
    }
    if (res.status === 429) {
      return { status: 429, revoked: false, rateLimited: true, error: 'Rate limit exceeded' };
    }
    return { status: res.status, revoked: false, rateLimited: false, error: `HTTP ${res.status}` };
  } catch (err) {
    return {
      status: 0,
      revoked: false,
      rateLimited: false,
      error: err instanceof Error ? err.message : 'Network error',
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function flushQueue(
  config: CollectorConfig,
  state: CollectorState,
  timeoutMs: number = 6000
): Promise<{ flushedBatches: number; remainingBatches: number; revoked: boolean; error?: string }> {
  const queue = readQueuedBatches();
  if (queue.length === 0) {
    return { flushedBatches: 0, remainingBatches: 0, revoked: false };
  }

  if (!config.serverUrl || !config.token) {
    return {
      flushedBatches: 0,
      remainingBatches: queue.length,
      revoked: false,
      error: 'Not signed in',
    };
  }

  let flushed = 0;
  for (let i = 0; i < queue.length; i += 10) {
    const chunk = queue.slice(i, i + 10);
    const res = await postCaptureBatch(config, chunk, timeoutMs);
    if (res.status >= 200 && res.status < 300) {
      flushed += chunk.length;
      state.lastEventSentAt = new Date().toISOString();
      state.revoked = false;
      continue;
    }

    const remaining = queue.slice(i);
    replaceQueuedBatches(remaining);
    if (res.revoked) {
      state.revoked = true;
    }
    saveState(state);
    return {
      flushedBatches: flushed,
      remainingBatches: remaining.length,
      revoked: res.revoked,
      error: res.error,
    };
  }

  replaceQueuedBatches([]);
  saveState(state);
  return { flushedBatches: flushed, remainingBatches: 0, revoked: false };
}

export async function sendOrQueueBatch(
  config: CollectorConfig,
  state: CollectorState,
  batch: QueuedCaptureBatch,
  timeoutMs: number = 4000
): Promise<SendResult> {
  if (batch.events.length === 0 && !batch.sessionEnded) {
    return { sent: false, queued: false, revoked: Boolean(state.revoked) };
  }

  if (!config.serverUrl || !config.token) {
    enqueueBatch(batch);
    saveState(state);
    return { sent: false, queued: true, revoked: false, error: 'Not signed in; event queued locally' };
  }

  // First try flushing any older queued batches cleanly
  const flushRes = await flushQueue(config, state, timeoutMs);
  if (flushRes.revoked) {
    return { sent: false, queued: false, revoked: true, error: 'revoked' };
  }

  const res = await postCaptureBatch(config, [batch], timeoutMs);
  if (res.status >= 200 && res.status < 300) {
    state.lastEventSentAt = new Date().toISOString();
    state.revoked = false;
    saveState(state);
    return { sent: true, queued: false, revoked: false };
  }

  if (res.revoked) {
    state.revoked = true;
    saveState(state);
    return { sent: false, queued: false, revoked: true, error: 'revoked' };
  }

  enqueueBatch(batch);
  saveState(state);
  return {
    sent: false,
    queued: true,
    revoked: false,
    rateLimited: res.rateLimited,
    error: res.error,
  };
}
