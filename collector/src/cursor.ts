import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile, ensureHomeDirs, getAgentMemoryHome } from './config';

export interface CursorState {
  offset: number;
  generation: number;
  headHash: string;
  hidden: number;
  pendingReply: string | null;
  lastReply: string | null;
}

export function getCursorPath(sourceTool: string, sessionId: string, destinationKey: string): string {
  const destHash = createHash('sha256').update(destinationKey).digest('hex').slice(0, 16);
  const safeSes = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(getAgentMemoryHome(), 'cursors', sourceTool, `${safeSes}.${destHash}.json`);
}

export function readCursor(
  sourceTool: string,
  sessionId: string,
  destinationKey: string
): CursorState | null {
  const cursorPath = getCursorPath(sourceTool, sessionId, destinationKey);
  if (!fs.existsSync(cursorPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(cursorPath, 'utf8')) as CursorState;
  } catch {
    return null;
  }
}

export function commitCursor(
  sourceTool: string,
  sessionId: string,
  destinationKey: string,
  state: CursorState
): void {
  const cursorPath = getCursorPath(sourceTool, sessionId, destinationKey);
  atomicWriteFile(cursorPath, JSON.stringify(state, null, 2) + '\n', 0o600);
}

export function computeHeadHash(filePath: string, consumedBytes: number): string {
  const limit = Math.min(Math.max(0, consumedBytes), 4096);
  if (limit === 0) return '';
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(limit);
    const bytesRead = fs.readSync(fd, buf, 0, limit, 0);
    return createHash('sha256').update(buf.subarray(0, bytesRead)).digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

export interface IncrementalReadResult {
  lines: string[];
  offsetStart: number;
  offsetEnd: number;
  generation: number;
  nextState: CursorState;
}

export function readIncrementalJsonl(
  filePath: string,
  sourceTool: string,
  sessionId: string,
  destinationKey: string,
  opts?: { startFromEndIfNew?: boolean }
): IncrementalReadResult {
  if (!fs.existsSync(filePath)) {
    const emptyState: CursorState = {
      offset: 0,
      generation: 0,
      headHash: '',
      hidden: 0,
      pendingReply: null,
      lastReply: null,
    };
    return {
      lines: [],
      offsetStart: 0,
      offsetEnd: 0,
      generation: 0,
      nextState: emptyState,
    };
  }

  const stat = fs.statSync(filePath);
  const existing = readCursor(sourceTool, sessionId, destinationKey);

  let offset = existing?.offset ?? 0;
  let generation = existing?.generation ?? 0;
  let hidden = existing?.hidden ?? 0;
  const pendingReply = existing?.pendingReply ?? null;
  const lastReply = existing?.lastReply ?? null;

  if (!existing && opts?.startFromEndIfNew) {
    const rawBuf = fs.readFileSync(filePath);
    const lastNl = rawBuf.lastIndexOf(0x0a);
    const endOffset = lastNl >= 0 ? lastNl + 1 : 0;
    const initState: CursorState = {
      offset: endOffset,
      generation: 0,
      headHash: computeHeadHash(filePath, endOffset),
      hidden: 0,
      pendingReply: null,
      lastReply: null,
    };
    return {
      lines: [],
      offsetStart: endOffset,
      offsetEnd: endOffset,
      generation: 0,
      nextState: initState,
    };
  }

  if (existing) {
    const prefixHashAtExistingOffset =
      stat.size >= existing.offset ? computeHeadHash(filePath, existing.offset) : '';
    if (
      stat.size < existing.offset ||
      (existing.headHash && existing.headHash !== prefixHashAtExistingOffset)
    ) {
      offset = 0;
      generation = existing.generation + 1;
      hidden = 0;
    }
  }

  const unchangedHeadHash = computeHeadHash(filePath, offset);

  if (stat.size <= offset) {
    return {
      lines: [],
      offsetStart: offset,
      offsetEnd: offset,
      generation,
      nextState: {
        offset,
        generation,
        headHash: unchangedHeadHash,
        hidden,
        pendingReply,
        lastReply,
      },
    };
  }

  const fd = fs.openSync(filePath, 'r');
  try {
    const len = stat.size - offset;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, offset);

    // Only consume up to the last complete newline so half-written lines wait
    const lastNl = buf.lastIndexOf(0x0a);
    if (lastNl < 0) {
      return {
        lines: [],
        offsetStart: offset,
        offsetEnd: offset,
        generation,
        nextState: {
          offset,
          generation,
          headHash: unchangedHeadHash,
          hidden,
          pendingReply,
          lastReply,
        },
      };
    }

    const completeSlice = buf.subarray(0, lastNl + 1).toString('utf8');
    const lines = completeSlice
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter((l) => l.length > 0);

    const offsetEnd = offset + lastNl + 1;
    const nextHeadHash = computeHeadHash(filePath, offsetEnd);
    return {
      lines,
      offsetStart: offset,
      offsetEnd,
      generation,
      nextState: {
        offset: offsetEnd,
        generation,
        headHash: nextHeadHash,
        hidden,
        pendingReply,
        lastReply,
      },
    };
  } finally {
    fs.closeSync(fd);
  }
}

export function buildLineIdempotencyKey(
  sourceTool: string,
  sessionId: string,
  generation: number,
  offsetStart: number,
  lineIndex: number
): string {
  return createHash('sha256')
    .update(`${sourceTool}|${sessionId}|${generation}|${offsetStart}|${lineIndex}`)
    .digest('hex');
}

export async function withSessionLock<T>(
  sessionKey: string,
  fn: () => Promise<T>,
  opts?: { retryMs?: number; timeoutMs?: number; staleMs?: number }
): Promise<T> {
  const home = ensureHomeDirs();
  const safeKey = sessionKey.replace(/[^a-zA-Z0-9._-]/g, '_');
  const lockPath = path.join(home, 'locks', `${safeKey}.lock`);
  const retryMs = opts?.retryMs ?? 50;
  const timeoutMs = opts?.timeoutMs ?? 25_000;
  const staleMs = opts?.staleMs ?? 35_000;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(fd, `${process.pid}\n`);
      fs.closeSync(fd);
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs >= staleMs) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        // Race with unlock
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for session lock (${safeKey})`);
      }
      await new Promise((r) => setTimeout(r, retryMs));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
    } catch {
      // ignore unlock cleanup errors
    }
  }
}
