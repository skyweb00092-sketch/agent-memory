import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getAgentMemoryHome, logCollectorEvent, readConfig, readCredentials } from './config';
import {
  commitCursor,
  readIncrementalJsonl,
  withSessionLock,
} from './cursor';
import { detectGitMetadata, parseJsonlLinesToEvents } from './parsers';
import { postBatchOrSpool } from './upload';

function getUserHomeDir(): string {
  return process.env.AGENT_MEMORY_HOME
    ? path.dirname(process.env.AGENT_MEMORY_HOME)
    : process.env.HOME || os.homedir();
}

function walkJsonlFiles(dir: string, matcher: (fullPath: string) => boolean, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      walkJsonlFiles(full, matcher, out);
    } else if (e.isFile() && matcher(full)) {
      out.push(full);
    }
  }
  return out;
}

export function discoverTranscriptFiles(): Array<{
  filePath: string;
  sourceTool: 'antigravity' | 'codex';
  sessionId: string;
}> {
  const home = getUserHomeDir();
  const discovered: Array<{
    filePath: string;
    sourceTool: 'antigravity' | 'codex';
    sessionId: string;
  }> = [];

  for (const agyBase of [
    path.join(home, '.gemini', 'antigravity-cli', 'brain'),
    path.join(home, '.gemini', 'jetski', 'brain'),
  ]) {
    const files = walkJsonlFiles(agyBase, (p) => p.endsWith('transcript.jsonl'));
    for (const f of files) {
      const parts = f.split(path.sep);
      const brainIdx = parts.lastIndexOf('brain');
      const cid = brainIdx >= 0 && parts[brainIdx + 1] ? parts[brainIdx + 1] : path.basename(path.dirname(f));
      discovered.push({ filePath: f, sourceTool: 'antigravity', sessionId: cid });
    }
  }

  const codexHome = process.env.CODEX_HOME || path.join(home, '.codex');
  for (const sub of ['sessions', 'archived_sessions']) {
    const codexFiles = walkJsonlFiles(
      path.join(codexHome, sub),
      (p) => p.endsWith('.jsonl') && (path.basename(p).startsWith('rollout-') || sub === 'sessions')
    );
    for (const f of codexFiles) {
      const base = path.basename(f, '.jsonl');
      discovered.push({ filePath: f, sourceTool: 'codex', sessionId: base });
    }
  }

  return discovered;
}

export async function syncSingleTranscriptFile(input: {
  filePath: string;
  sourceTool: string;
  sessionId: string;
  projectName?: string;
  repoUrl?: string | null;
  defaultBranch?: string;
  repoRoot?: string;
  overrideUrl?: string;
  startFromEndIfNew?: boolean;
}): Promise<{
  uploaded: number;
  spooled: boolean;
  generation: number;
  offsetStart: number;
  offsetEnd: number;
  parseErrorRate: number;
  revoked?: boolean;
}> {
  const cfg = readConfig();
  const creds = readCredentials();
  const destKey = input.overrideUrl || creds?.serverUrl || cfg.serverUrl || 'local';
  const cwd = input.repoRoot || process.cwd();
  const git = detectGitMetadata(cwd);
  const projectName = input.projectName || git.projectName;

  return withSessionLock(`${input.sourceTool}_${input.sessionId}`, async () => {
    const read = readIncrementalJsonl(
      input.filePath,
      input.sourceTool,
      input.sessionId,
      destKey,
      { startFromEndIfNew: input.startFromEndIfNew }
    );

    if (read.lines.length === 0) {
      if (input.startFromEndIfNew && read.offsetEnd > 0) {
        commitCursor(input.sourceTool, input.sessionId, destKey, read.nextState);
      }
      return {
        uploaded: 0,
        spooled: false,
        generation: read.generation,
        offsetStart: read.offsetStart,
        offsetEnd: read.offsetEnd,
        parseErrorRate: 0,
      };
    }

    const parsed = parseJsonlLinesToEvents({
      lines: read.lines,
      defaultSourceTool: input.sourceTool,
      defaultSessionId: input.sessionId,
      generation: read.generation,
      offsetStart: read.offsetStart,
      repoRoot: git.localPathHint,
    });

    if (parsed.parseErrorRate > 0.05) {
      logCollectorEvent(
        `warning parseErrorRate=${(parsed.parseErrorRate * 100).toFixed(1)}% tool=${input.sourceTool}`
      );
    }

    if (parsed.events.length === 0) {
      // Nothing to send after filtering/private removal: safe to advance cursor
      commitCursor(input.sourceTool, input.sessionId, destKey, read.nextState);
      return {
        uploaded: 0,
        spooled: false,
        generation: read.generation,
        offsetStart: read.offsetStart,
        offsetEnd: read.offsetEnd,
        parseErrorRate: parsed.parseErrorRate,
      };
    }

    const res = await postBatchOrSpool(
      {
        projectName,
        repoUrl: input.repoUrl !== undefined ? input.repoUrl : git.repoUrl,
        localPathHint: git.localPathHint,
        defaultBranch: input.defaultBranch || git.defaultBranch,
        events: parsed.events,
        cursorCommit: {
          sourceTool: input.sourceTool,
          sessionId: input.sessionId,
          destinationKey: destKey,
          state: read.nextState,
        },
      },
      { overrideUrl: input.overrideUrl }
    );

    if (res.status === 401 || res.status === 403) {
      return {
        uploaded: 0,
        spooled: false,
        generation: read.generation,
        offsetStart: read.offsetStart,
        offsetEnd: read.offsetEnd,
        parseErrorRate: parsed.parseErrorRate,
        revoked: true,
      };
    }

    return {
      uploaded: res.ok && !res.spooled ? parsed.events.length : 0,
      spooled: res.spooled,
      generation: read.generation,
      offsetStart: read.offsetStart,
      offsetEnd: read.offsetEnd,
      parseErrorRate: parsed.parseErrorRate,
    };
  });
}

export async function scanAndSyncDiscoveredTranscripts(opts?: {
  startFromEndIfNew?: boolean;
  overrideUrl?: string;
}): Promise<{ syncedEvents: number; scannedFiles: number; revoked: boolean }> {
  const files = discoverTranscriptFiles();
  let syncedEvents = 0;
  let revoked = false;
  for (const f of files) {
    const r = await syncSingleTranscriptFile({
      filePath: f.filePath,
      sourceTool: f.sourceTool,
      sessionId: f.sessionId,
      startFromEndIfNew: opts?.startFromEndIfNew,
      overrideUrl: opts?.overrideUrl,
    });
    syncedEvents += r.uploaded;
    if (r.revoked) {
      revoked = true;
      break;
    }
  }
  return { syncedEvents, scannedFiles: files.length, revoked };
}

export function getWatcherPidPath(): string {
  return path.join(getAgentMemoryHome(), 'watcher.pid');
}

export function isWatcherAlive(): boolean {
  const pidPath = getWatcherPidPath();
  if (!fs.existsSync(pidPath)) return false;
  try {
    const pid = Number(fs.readFileSync(pidPath, 'utf8').trim());
    if (!Number.isInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    try {
      fs.unlinkSync(pidPath);
    } catch {
      // ignore
    }
    return false;
  }
}

export function checkBinaryVersion(binName: string): string {
  try {
    const out = execFileSync(binName, ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500,
    }).trim();
    const match = /\d+\.\d+(?:\.\d+)?/.exec(out);
    return match ? match[0] : out.slice(0, 20) || 'installed';
  } catch {
    return 'missing';
  }
}
