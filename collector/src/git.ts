import { execFileSync } from 'node:child_process';
import path from 'node:path';
import type { RawCollectorEvent } from './filter.js';
import { redactText } from './redact.js';

export interface GitRepoInfo {
  repoRoot: string;
  repoUrl: string | null;
  name: string;
}

function runGit(args: string[], cwd: string): string | null {
  try {
    const out = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    });
    return out.trim();
  } catch {
    return null;
  }
}

export function sanitizeGitRemoteUrl(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = redactText(raw.trim());
  if (!trimmed) return null;
  // Convert git@host:owner/repo.git -> https://host/owner/repo
  const scp = /^git@([^:]+):(.+)$/i.exec(trimmed);
  if (scp) {
    return `https://${scp[1].toLowerCase()}/${scp[2].replace(/\.git$/i, '').replace(/\/+$/, '')}`;
  }
  try {
    const parsed = new URL(trimmed);
    parsed.username = '';
    parsed.password = '';
    parsed.hash = '';
    parsed.search = '';
    return parsed.toString().replace(/\.git$/i, '').replace(/\/+$/, '');
  } catch {
    return trimmed.replace(/\.git$/i, '').replace(/\/+$/, '');
  }
}

export function detectRepoInfo(cwd: string): GitRepoInfo | null {
  const repoRoot = runGit(['rev-parse', '--show-toplevel'], cwd);
  if (!repoRoot) return null;

  const rawRemote = runGit(['remote', 'get-url', 'origin'], repoRoot);
  const repoUrl = sanitizeGitRemoteUrl(rawRemote);
  let name = path.basename(repoRoot);
  if (repoUrl) {
    const lastSeg = repoUrl.split('/').filter(Boolean).pop();
    if (lastSeg) name = lastSeg;
  }

  return {
    repoRoot,
    repoUrl,
    name,
  };
}

export function collectNewGitCommits(
  repoRoot: string,
  lastSeenSha?: string,
  limit: number = 15
): { events: RawCollectorEvent[]; latestSha: string | null } {
  const latestSha = runGit(['rev-parse', 'HEAD'], repoRoot);
  if (!latestSha) {
    return { events: [], latestSha: null };
  }
  if (lastSeenSha && latestSha === lastSeenSha) {
    return { events: [], latestSha };
  }

  const rangeArg = lastSeenSha ? `${lastSeenSha}..HEAD` : `-n`;
  const args = lastSeenSha
    ? ['log', rangeArg, `--max-count=${limit}`, '--format=%H%x1f%aI%x1f%s']
    : ['log', `-${Math.min(5, limit)}`, '--format=%H%x1f%aI%x1f%s'];

  const rawLog = runGit(args, repoRoot);
  if (!rawLog) {
    // Fallback if lastSeenSha no longer in history (e.g. rebase)
    const fallbackLog = runGit(['log', '-5', '--format=%H%x1f%aI%x1f%s'], repoRoot);
    if (!fallbackLog) return { events: [], latestSha };
    return {
      events: parseGitLogLines(repoRoot, fallbackLog),
      latestSha,
    };
  }

  return {
    events: parseGitLogLines(repoRoot, rawLog),
    latestSha,
  };
}

function parseGitLogLines(repoRoot: string, rawLog: string): RawCollectorEvent[] {
  const sessionId = `git-${path.basename(repoRoot)}`;
  const events: RawCollectorEvent[] = [];
  for (const line of rawLog.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [sha, authoredAt, subject] = trimmed.split('\x1f');
    if (!sha || !subject) continue;
    events.push({
      source: 'git',
      sessionId,
      eventType: 'commit',
      content: redactText(`commit ${sha.slice(0, 7)}: ${subject}`),
      importance: 70,
      dedupeSeed: `git:${sha}`,
      createdAt: authoredAt || new Date().toISOString(),
    });
  }
  // Oldest first so chronological order matches session replay
  return events.reverse();
}
