#!/usr/bin/env node
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile, ensureHomeDirs, getAgentMemoryHome, readConfig, readCredentials } from '../config';
import { buildCaptureHeaders } from '../upload';

interface RecallCache {
  queries: Record<string, { ts: number; text: string }>;
  shownIdsBySession: Record<string, string[]>;
}

const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_SHOWN_PER_SESSION = 500;

function readRecallCache(): RecallCache {
  const p = path.join(getAgentMemoryHome(), 'recall-cache.json');
  if (!fs.existsSync(p)) return { queries: {}, shownIdsBySession: {} };
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8')) as RecallCache;
  } catch {
    return { queries: {}, shownIdsBySession: {} };
  }
}

function writeRecallCache(cache: RecallCache): void {
  ensureHomeDirs();
  const p = path.join(getAgentMemoryHome(), 'recall-cache.json');
  atomicWriteFile(p, JSON.stringify(cache), 0o600);
}

export function shouldSkipPrompt(prompt: string): boolean {
  const clean = prompt.trim();
  if (clean.length < 12) return true;
  if (/^[\/!#]/.test(clean)) return true;
  return false;
}

async function main() {
  let stdinRaw = '';
  try {
    stdinRaw = fs.readFileSync(0, 'utf8');
  } catch {
    return;
  }

  let payload: {
    session_id?: string;
    conversationId?: string;
    prompt?: string;
    lastUserInput?: string;
    project?: string;
  } = {};
  try {
    if (stdinRaw.trim()) payload = JSON.parse(stdinRaw) as typeof payload;
  } catch {
    return;
  }

  const prompt = String(payload.prompt ?? payload.lastUserInput ?? '').trim();
  if (shouldSkipPrompt(prompt)) {
    return;
  }

  const query = prompt.slice(0, 500);
  const queryHash = createHash('sha256').update(query).digest('hex').slice(0, 16);
  const sessionId = String(payload.session_id ?? payload.conversationId ?? 'default');
  const cache = readRecallCache();
  const cached = cache.queries[queryHash];
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    if (cached.text) process.stdout.write(cached.text + '\n');
    return;
  }

  const creds = readCredentials();
  const cfg = readConfig();
  const baseUrl = process.env.AMC_BASE_URL || creds?.serverUrl || cfg.serverUrl;
  const token = creds?.token;
  if (!baseUrl || !token) return;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3800);

  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, '')}/api/recall`, {
      method: 'POST',
      headers: buildCaptureHeaders(token),
      body: JSON.stringify({
        mode: 'prompt',
        query,
        project: payload.project,
        limit: 15,
        minSimilarity: 0.55,
      }),
      signal: controller.signal,
    });
    if (!res.ok) return;
    const json = (await res.json()) as {
      results?: Array<{ id: string; kind: string; text: string; similarity: number }>;
    };
    const already = new Set(cache.shownIdsBySession[sessionId] ?? []);
    const fresh = (json.results ?? []).filter((r) => !already.has(r.id)).slice(0, 15);
    if (fresh.length === 0) {
      cache.queries[queryHash] = { ts: Date.now(), text: '' };
      writeRecallCache(cache);
      return;
    }

    const lines = fresh.map((r) => `- [${r.kind}] ${r.text.slice(0, 300)}`);
    const block = `<agent-memory-recall>\n${lines.join('\n')}\n</agent-memory-recall>`;

    const updatedShown = [...already, ...fresh.map((r) => r.id)].slice(-MAX_SHOWN_PER_SESSION);
    cache.shownIdsBySession[sessionId] = updatedShown;
    cache.queries[queryHash] = { ts: Date.now(), text: block };
    writeRecallCache(cache);

    process.stdout.write(block + '\n');
  } catch {
    // <= 4 s budget exceeded: inject nothing
  } finally {
    clearTimeout(timer);
  }
}

if (require.main === module) {
  main().catch(() => process.exit(0));
}
