#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { execFile } from 'node:child_process';
import { scanCodexSessions } from './codex.js';
import {
  countQueuedEvents,
  getDefaultClaudeSettingsPath,
  getDefaultCodexSessionsDir,
  loadConfig,
  loadState,
  registerWatchedRepo,
  saveConfig,
  saveState,
  type CollectorConfig,
} from './config.js';
import { filterAndNormalizeEvents } from './filter.js';
import { collectNewGitCommits, detectRepoInfo } from './git.js';
import {
  CLAUDE_HOOK_EVENTS,
  countInstalledClaudeHooks,
  extractClaudeHookBatch,
  installClaudeHooks,
  uninstallClaudeHooks,
  type ClaudeHookEventName,
  type ClaudeHookPayload,
} from './hooks.js';
import { redactText } from './redact.js';
import { flushQueue, sendOrQueueBatch } from './transport.js';

function parseFlags(args: string[]): { flags: Record<string, string | boolean>; positionals: string[] } {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx !== -1) {
        flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      } else {
        const key = arg.slice(2);
        const next = args[i + 1];
        if (next && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { flags, positionals };
}

async function promptLine(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (ans) => {
      rl.close();
      resolve(ans.trim());
    });
  });
}

function tryOpenBrowser(url: string): void {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', url] : [url];
  try {
    execFile(cmd, args, () => undefined);
  } catch {
    // Ignore if headless / no desktop opener
  }
}

async function authenticateViaBrowser(serverUrl: string): Promise<{ token: string; connectionId: string }> {
  const stateParam = randomUUID();

  let resolveCallback!: (res: { token: string; connectionId: string }) => void;
  let rejectCallback!: (err: Error) => void;
  const donePromise = new Promise<{ token: string; connectionId: string }>((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });

  const server = http.createServer((req, res) => {
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (parsed.pathname !== '/callback') {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const token = parsed.searchParams.get('token');
    const connectionId = parsed.searchParams.get('connectionId') ?? '';
    const returnedState = parsed.searchParams.get('state');
    if (!token || returnedState !== stateParam) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Invalid or mismatched authorization callback');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><body><h2>Agent Memory collector linked</h2><p>You can close this tab and return to your terminal.</p></body></html>');
    resolveCallback({ token, connectionId });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = addr && typeof addr === 'object' ? addr.port : 0;
  const callbackUrl = `http://127.0.0.1:${port}/callback`;

  const connectUrl = new URL(`${serverUrl.replace(/\/+$/, '')}/connect/collector`);
  connectUrl.searchParams.set('callback', callbackUrl);
  connectUrl.searchParams.set('state', stateParam);
  connectUrl.searchParams.set('agentName', `collector@${os.hostname()}`);

  console.log(`Opening Clerk sign-in in your browser:\n  ${connectUrl.toString()}`);
  tryOpenBrowser(connectUrl.toString());

  const timeout = setTimeout(() => {
    rejectCallback(new Error('Timed out waiting for browser sign-in (120s)'));
  }, 120_000);

  try {
    return await donePromise;
  } finally {
    clearTimeout(timeout);
    server.close();
  }
}

async function readStdinText(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function cmdInit(args: string[]): Promise<void> {
  const { flags } = parseFlags(args);
  const existing = loadConfig();

  let serverUrl =
    (typeof flags['server-url'] === 'string' && flags['server-url']) ||
    process.env.AGENT_MEMORY_SERVER_URL ||
    existing.serverUrl;

  if (!serverUrl) {
    serverUrl = await promptLine('Agent Memory server URL (e.g. https://agent-memory-jade.vercel.app): ');
  }
  serverUrl = serverUrl.trim().replace(/\/+$/, '');
  if (!serverUrl) {
    throw new Error('Server URL is required.');
  }

  const claudeSettingsPath =
    (typeof flags['claude-settings'] === 'string' && flags['claude-settings']) ||
    existing.claudeSettingsPath ||
    getDefaultClaudeSettingsPath();

  const tokenFromEnv = process.env.AGENT_MEMORY_COLLECTOR_TOKEN;
  const skipBrowser = Boolean(flags['no-browser']);

  let token = existing.token;
  let connectionId = existing.connectionId;

  if (tokenFromEnv) {
    token = tokenFromEnv.trim();
    connectionId = process.env.AGENT_MEMORY_CONNECTION_ID ?? connectionId;
  } else if (!skipBrowser) {
    const auth = await authenticateViaBrowser(serverUrl);
    token = auth.token;
    connectionId = auth.connectionId;
  }

  const config: CollectorConfig = {
    ...existing,
    serverUrl,
    token,
    connectionId,
    claudeSettingsPath,
  };
  saveConfig(config);

  const state = loadState();
  state.revoked = false;
  const repoInfo = detectRepoInfo(process.cwd());
  registerWatchedRepo(state, repoInfo?.repoRoot);
  saveState(state);

  const cliScriptPath = path.resolve(import.meta.dirname, 'cli.js');
  const installedCount = installClaudeHooks(claudeSettingsPath, cliScriptPath);

  console.log(`Signed in: ${config.token ? 'yes' : 'no'}`);
  console.log(`Hooks installed: ${installedCount}`);
}

function cmdStatus(): void {
  const config = loadConfig();
  const state = loadState();
  const claudeSettingsPath = config.claudeSettingsPath || getDefaultClaudeSettingsPath();
  const hooksInstalled = countInstalledClaudeHooks(claudeSettingsPath);
  const eventsQueued = countQueuedEvents();
  const signedIn = Boolean(config.token && !state.revoked);

  console.log(`Signed in: ${signedIn ? 'yes' : 'no'}`);
  if (state.revoked) {
    console.log('Connection status: revoked');
  }
  console.log(`Hooks installed: ${hooksInstalled}`);
  console.log(`Last event sent: ${state.lastEventSentAt ?? 'never'}`);
  console.log(`Events queued: ${eventsQueued}`);
  if (config.serverUrl) {
    console.log(`Server URL: ${config.serverUrl}`);
  }
}

async function cmdSync(args: string[]): Promise<void> {
  const { flags } = parseFlags(args);
  const config = loadConfig();
  const state = loadState();

  const codexDir =
    (typeof flags['codex-dir'] === 'string' && flags['codex-dir']) ||
    getDefaultCodexSessionsDir(config);

  const repoInfo = detectRepoInfo(process.cwd());
  registerWatchedRepo(state, repoInfo?.repoRoot);

  // 1. Flush queued events first
  const flushRes = await flushQueue(config, state);
  if (flushRes.revoked) {
    console.log('Sync failed: connection was revoked on the dashboard.');
    console.log(`Events queued: ${countQueuedEvents()}`);
    return;
  }

  let sentCount = flushRes.flushedBatches;
  let queuedCount = flushRes.remainingBatches;

  // 2. Scan Codex session JSONL files
  const codexBatches = scanCodexSessions(codexDir, state);
  for (const batch of codexBatches) {
    const res = await sendOrQueueBatch(config, state, batch);
    if (res.revoked) {
      console.log('Sync stopped: connection was revoked on the dashboard.');
      return;
    }
    if (res.sent) sentCount += 1;
    if (res.queued) queuedCount += 1;
  }

  // 3. Scan new git commits on watched repos
  for (const repoRoot of state.watchedRepos) {
    if (!fs.existsSync(repoRoot)) continue;
    const info = detectRepoInfo(repoRoot);
    if (!info) continue;
    const gitRes = collectNewGitCommits(info.repoRoot, state.gitCursors[info.repoRoot]);
    if (gitRes.latestSha) {
      state.gitCursors[info.repoRoot] = gitRes.latestSha;
    }
    const filtered = filterAndNormalizeEvents(gitRes.events);
    if (filtered.length > 0) {
      const res = await sendOrQueueBatch(config, state, {
        source: 'git',
        sessionId: `git-${info.name}`,
        project: {
          name: info.name,
          repoUrl: info.repoUrl,
          localPathHint: info.repoRoot,
        },
        events: filtered,
      });
      if (res.revoked) {
        console.log('Sync stopped: connection was revoked on the dashboard.');
        return;
      }
      if (res.sent) sentCount += 1;
      if (res.queued) queuedCount += 1;
    }
  }

  saveState(state);
  const remainingEvents = countQueuedEvents();
  console.log(
    `Sync complete. Batches sent: ${sentCount}, queued: ${queuedCount}, Events queued: ${remainingEvents}`
  );
}

function cmdTestRedact(args: string[]): void {
  const text = args.join(' ');
  console.log(redactText(text));
}

function cmdUninstall(args: string[]): void {
  const { flags } = parseFlags(args);
  const config = loadConfig();
  const claudeSettingsPath =
    (typeof flags['claude-settings'] === 'string' && flags['claude-settings']) ||
    config.claudeSettingsPath ||
    getDefaultClaudeSettingsPath();

  const remaining = uninstallClaudeHooks(claudeSettingsPath);
  console.log(`Hooks installed: ${remaining}`);
}

async function cmdHook(args: string[]): Promise<void> {
  const { flags, positionals } = parseFlags(args);
  const hookEvent = positionals[0] as ClaudeHookEventName | undefined;
  if (!hookEvent || !CLAUDE_HOOK_EVENTS.includes(hookEvent)) {
    return;
  }

  const stdinRaw = await readStdinText();
  let payload: ClaudeHookPayload = {};
  if (stdinRaw.trim()) {
    try {
      payload = JSON.parse(stdinRaw) as ClaudeHookPayload;
    } catch {
      payload = {};
    }
  }

  const config = loadConfig();
  const state = loadState();

  const batch = extractClaudeHookBatch(hookEvent, payload, state);
  registerWatchedRepo(state, batch.repoRoot);
  saveState(state);

  if (batch.events.length === 0 && !batch.sessionEnded) {
    return;
  }

  const timeoutMs = flags.fast ? 1200 : 4000;
  await sendOrQueueBatch(
    config,
    state,
    {
      source: 'claude_code',
      sessionId: batch.sessionId,
      sessionEnded: batch.sessionEnded,
      project: batch.project,
      events: batch.events,
    },
    timeoutMs
  );
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case 'init':
      await cmdInit(rest);
      break;
    case 'status':
      cmdStatus();
      break;
    case 'sync':
      await cmdSync(rest);
      break;
    case 'test-redact':
      cmdTestRedact(rest);
      break;
    case 'uninstall':
      cmdUninstall(rest);
      break;
    case 'hook':
      await cmdHook(rest);
      break;
    default:
      console.log(
        [
          'Usage: agent-memory-collector <command>',
          '  init          Link account & install 6 Claude Code hooks',
          '  status        Show sign-in, hooks, last event sent, and queued count',
          '  sync          Flush queue, read ~/.codex/sessions, and sync git commits',
          '  test-redact   Preview local secret redaction on sample text',
          '  uninstall     Remove installed Claude Code hooks',
        ].join('\n')
      );
      process.exitCode = command ? 1 : 0;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
