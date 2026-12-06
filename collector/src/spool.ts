import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensureHomeDirs, getAgentMemoryHome } from './config';

export interface SpoolBatch {
  filePath: string;
  payload: {
    projectName?: string;
    repoUrl?: string | null;
    localPathHint?: string | null;
    defaultBranch?: string | null;
    deviceId?: string | null;
    deviceName?: string | null;
    events: Array<Record<string, unknown>>;
    cursorCommit?: {
      sourceTool: string;
      sessionId: string;
      destinationKey: string;
      state: {
        offset: number;
        generation: number;
        headHash: string;
        hidden: number;
        pendingReply: string | null;
        lastReply: string | null;
      };
    };
  };
}

export function getSpoolDir(): string {
  const home = ensureHomeDirs();
  return path.join(home, 'spool');
}

export function enqueueSpoolBatch(batch: SpoolBatch['payload']): string {
  const dir = getSpoolDir();
  const fileName = `${Date.now()}-${randomUUID().slice(0, 8)}.ndjson`;
  const filePath = path.join(dir, fileName);
  fs.writeFileSync(filePath, JSON.stringify(batch) + '\n', { encoding: 'utf8', mode: 0o600 });
  return filePath;
}

export function listSpoolBatches(): SpoolBatch[] {
  const dir = path.join(getAgentMemoryHome(), 'spool');
  if (!fs.existsSync(dir)) return [];
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.ndjson'))
    .sort();

  const out: SpoolBatch[] = [];
  for (const file of files) {
    const full = path.join(dir, file);
    try {
      const lines = fs
        .readFileSync(full, 'utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      for (const line of lines) {
        out.push({
          filePath: full,
          payload: JSON.parse(line) as SpoolBatch['payload'],
        });
      }
    } catch {
      // Skip malformed spool file without crashing
    }
  }
  return out;
}

export function removeSpoolFile(filePath: string): void {
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}

export function countSpoolItems(): number {
  const batches = listSpoolBatches();
  return batches.reduce((acc, b) => acc + (b.payload.events?.length ?? 0), 0);
}
