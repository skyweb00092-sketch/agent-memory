import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CaptureSource, FilteredCaptureEvent } from './filter.js';

export interface CollectorConfig {
  serverUrl?: string;
  token?: string;
  connectionId?: string;
  claudeSettingsPath?: string;
  codexSessionsDir?: string;
}

export interface CollectorState {
  lastEventSentAt?: string;
  revoked?: boolean;
  watchedRepos: string[];
  gitCursors: Record<string, string>;
  codexCursors: Record<
    string,
    { offset: number; mtimeMs: number; sessionId?: string; cwd?: string; endedSent?: boolean }
  >;
  transcriptCursors: Record<string, number>;
  sessionEditCounts: Record<string, number>;
}

export interface QueuedCaptureBatch {
  source: CaptureSource;
  sessionId: string;
  startedAt?: string;
  endedAt?: string;
  sessionEnded?: boolean;
  project?: {
    name?: string;
    repoUrl?: string | null;
    localPathHint?: string | null;
  };
  events: FilteredCaptureEvent[];
}

export function getCollectorHome(): string {
  return process.env.AGENT_MEMORY_COLLECTOR_HOME || path.join(os.homedir(), '.agent-memory-collector');
}

export function getDefaultClaudeSettingsPath(): string {
  return process.env.CLAUDE_SETTINGS_PATH || path.join(os.homedir(), '.claude', 'settings.json');
}

export function getDefaultCodexSessionsDir(config?: CollectorConfig): string {
  return (
    config?.codexSessionsDir ||
    process.env.CODEX_SESSIONS_DIR ||
    path.join(os.homedir(), '.codex', 'sessions')
  );
}

export function ensureCollectorHome(): string {
  const dir = getCollectorHome();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function getConfigPath(): string {
  return path.join(getCollectorHome(), 'config.json');
}

export function getStatePath(): string {
  return path.join(getCollectorHome(), 'state.json');
}

export function getQueuePath(): string {
  return path.join(getCollectorHome(), 'queue.jsonl');
}

export function loadConfig(): CollectorConfig {
  try {
    const raw = fs.readFileSync(getConfigPath(), 'utf8');
    return JSON.parse(raw) as CollectorConfig;
  } catch {
    return {};
  }
}

export function saveConfig(config: CollectorConfig): void {
  ensureCollectorHome();
  fs.writeFileSync(getConfigPath(), JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
}

export function loadState(): CollectorState {
  const empty: CollectorState = {
    watchedRepos: [],
    gitCursors: {},
    codexCursors: {},
    transcriptCursors: {},
    sessionEditCounts: {},
  };
  try {
    const raw = fs.readFileSync(getStatePath(), 'utf8');
    const parsed = JSON.parse(raw) as Partial<CollectorState>;
    return {
      ...empty,
      ...parsed,
      watchedRepos: Array.isArray(parsed.watchedRepos) ? parsed.watchedRepos : [],
      gitCursors: parsed.gitCursors ?? {},
      codexCursors: parsed.codexCursors ?? {},
      transcriptCursors: parsed.transcriptCursors ?? {},
      sessionEditCounts: parsed.sessionEditCounts ?? {},
    };
  } catch {
    return empty;
  }
}

export function saveState(state: CollectorState): void {
  ensureCollectorHome();
  // Cap map growth smoothly for long-running local use
  const editEntries = Object.entries(state.sessionEditCounts);
  if (editEntries.length > 500) {
    state.sessionEditCounts = Object.fromEntries(editEntries.slice(-250));
  }
  const transcriptEntries = Object.entries(state.transcriptCursors);
  if (transcriptEntries.length > 500) {
    state.transcriptCursors = Object.fromEntries(transcriptEntries.slice(-250));
  }
  fs.writeFileSync(getStatePath(), JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
}

export function readQueuedBatches(): QueuedCaptureBatch[] {
  const queuePath = getQueuePath();
  if (!fs.existsSync(queuePath)) return [];
  const raw = fs.readFileSync(queuePath, 'utf8');
  const batches: QueuedCaptureBatch[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      batches.push(JSON.parse(trimmed) as QueuedCaptureBatch);
    } catch {
      // Skip corrupted line rather than breaking queue flush
    }
  }
  return batches;
}

export function enqueueBatch(batch: QueuedCaptureBatch): void {
  if (batch.events.length === 0 && !batch.sessionEnded) return;
  ensureCollectorHome();
  fs.appendFileSync(getQueuePath(), JSON.stringify(batch) + '\n', { mode: 0o600 });
}

export function replaceQueuedBatches(batches: QueuedCaptureBatch[]): void {
  ensureCollectorHome();
  const queuePath = getQueuePath();
  if (batches.length === 0) {
    if (fs.existsSync(queuePath)) {
      fs.unlinkSync(queuePath);
    }
    return;
  }
  const content = batches.map((b) => JSON.stringify(b)).join('\n') + '\n';
  fs.writeFileSync(queuePath, content, { mode: 0o600 });
}

export function countQueuedEvents(batches: QueuedCaptureBatch[] = readQueuedBatches()): number {
  let count = 0;
  for (const b of batches) {
    count += b.events.length > 0 ? b.events.length : b.sessionEnded ? 1 : 0;
  }
  return count;
}

export function registerWatchedRepo(state: CollectorState, repoRoot: string | null | undefined): void {
  if (!repoRoot) return;
  if (!state.watchedRepos.includes(repoRoot)) {
    state.watchedRepos.push(repoRoot);
  }
}
