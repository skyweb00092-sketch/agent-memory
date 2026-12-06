#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import {
  clearCredentials,
  ensureHomeDirs,
  maskToken,
  readConfig,
  readCredentials,
  writeConfig,
  writeCredentials,
} from './config';
import {
  countInstalledHooks,
  installAllHooks,
  uninstallAllHooks,
} from './hooks';
import {
  detectGitMetadata,
  extractSubagentsFromStreamJson,
  resolveChildTranscriptPath,
  sanitizePayloadObject,
} from './parsers';
import { redactText } from './redact';
import { processStreamJsonLines, runWrappedCommand } from './run';
import { countSpoolItems } from './spool';
import { buildCaptureHeaders, drainSpool, postBatchOrSpool } from './upload';
import {
  checkBinaryVersion,
  getWatcherPidPath,
  isWatcherAlive,
  scanAndSyncDiscoveredTranscripts,
  syncSingleTranscriptFile,
} from './watch';

function parseFlags(args: string[]): {
  flags: Record<string, string | boolean>;
  positionals: string[];
  afterDashDash: string[];
} {
  const dashIdx = args.indexOf('--');
  const head = dashIdx >= 0 ? args.slice(0, dashIdx) : args;
  const afterDashDash = dashIdx >= 0 ? args.slice(dashIdx + 1) : [];

  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];

  for (let i = 0; i < head.length; i++) {
    const tok = head[i];
    if (tok.startsWith('--')) {
      const eqIdx = tok.indexOf('=');
      if (eqIdx >= 0) {
        flags[tok.slice(2, eqIdx)] = tok.slice(eqIdx + 1);
      } else {
        const key = tok.slice(2);
        const next = head[i + 1];
        if (next && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(tok);
    }
  }

  return { flags, positionals, afterDashDash };
}

async function promptLine(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

async function runDeviceLoginFlow(serverUrl: string, deviceName: string): Promise<{
  token: string;
  tokenLast4: string;
  connectionId?: string;
}> {
  const base = serverUrl.replace(/\/$/, '');
  const bypass =
    process.env.VERCEL_PROTECTION_BYPASS_SECRET || process.env.AMC_BYPASS_SECRET;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (bypass) headers['x-vercel-protection-bypass'] = bypass;

  const startRes = await fetch(`${base}/api/auth/device/code`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ deviceName, scopes: ['capture:write', 'mcp:read'] }),
  });
  if (!startRes.ok) {
    throw new Error(`Device auth initiation failed (${startRes.status})`);
  }
  const startJson = (await startRes.json()) as {
    device_code: string;
    user_code: string;
    verification_uri: string;
    verification_uri_complete: string;
    interval?: number;
  };

  console.log(`Open on your phone or browser: ${startJson.verification_uri_complete}`);
  console.log(`Device Code: ${startJson.user_code}`);
  console.log('Waiting for approval...');

  const intervalMs = Math.max(2000, (startJson.interval ?? 3) * 1000);
  const deadline = Date.now() + 10 * 60 * 1000;

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, intervalMs));
    const pollRes = await fetch(`${base}/api/auth/device/token`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ device_code: startJson.device_code }),
    });
    const pollJson = (await pollRes.json().catch(() => ({}))) as {
      access_token?: string;
      token_last4?: string;
      connection_id?: string;
      error?: string;
    };
    if (pollRes.ok && pollJson.access_token) {
      return {
        token: pollJson.access_token,
        tokenLast4: pollJson.token_last4 || pollJson.access_token.slice(-4),
        connectionId: pollJson.connection_id,
      };
    }
    if (pollJson.error && pollJson.error !== 'authorization_pending') {
      throw new Error(`Device authorization failed: ${pollJson.error}`);
    }
  }
  throw new Error('Timed out waiting for device code approval');
}

async function cmdInit(flags: Record<string, string | boolean>) {
  ensureHomeDirs();
  const cfg = readConfig();
  const serverUrl =
    (typeof flags.url === 'string' ? flags.url : undefined) ||
    process.env.AMC_BASE_URL ||
    cfg.serverUrl ||
    (flags.yes ? 'https://agent-memory-jade.vercel.app' : await promptLine('Agent Memory server URL: '));

  const deviceName =
    (typeof flags.device === 'string' ? flags.device : undefined) || os.hostname();

  let signedIn = Boolean(readCredentials()?.token);
  if (typeof flags.token === 'string' && flags.token.trim()) {
    const tok = flags.token.trim();
    writeCredentials({
      serverUrl,
      token: tok,
      tokenLast4: tok.slice(-4),
      deviceName,
      deviceId: cfg.deviceId || `dev-${os.hostname()}`,
    });
    signedIn = true;
  } else if (!signedIn && flags['device-login']) {
    const issued = await runDeviceLoginFlow(serverUrl, deviceName);
    writeCredentials({
      serverUrl,
      token: issued.token,
      tokenLast4: issued.tokenLast4,
      connectionId: issued.connectionId,
      deviceName,
      deviceId: cfg.deviceId || `dev-${os.hostname()}`,
    });
    signedIn = true;
  }

  writeConfig({
    ...cfg,
    serverUrl,
    deviceName,
    deviceId: cfg.deviceId || `dev-${os.hostname()}`,
  });

  const git = detectGitMetadata(process.cwd());
  const installed = installAllHooks({ repoRoot: git.localPathHint });
  // Advance cursors for pre-existing transcripts from before install so history isn't bulk uploaded
  await scanAndSyncDiscoveredTranscripts({ startFromEndIfNew: true, overrideUrl: serverUrl }).catch(
    () => undefined
  );

  console.log(`Signed in: ${signedIn ? 'yes' : 'no'}`);
  console.log(`Hooks installed: agy=${installed.agyInstalled}/6 codex=${installed.codexInstalled}/4`);
}

async function cmdLogin(flags: Record<string, string | boolean>) {
  ensureHomeDirs();
  const cfg = readConfig();
  const serverUrl =
    (typeof flags.url === 'string' ? flags.url : undefined) ||
    process.env.AMC_BASE_URL ||
    cfg.serverUrl ||
    'https://agent-memory-jade.vercel.app';
  const deviceName =
    (typeof flags.device === 'string' ? flags.device : undefined) || os.hostname();

  if (typeof flags.token === 'string' && flags.token.trim()) {
    const tok = flags.token.trim();
    writeCredentials({
      serverUrl,
      token: tok,
      tokenLast4: tok.slice(-4),
      deviceName,
      deviceId: cfg.deviceId || `dev-${os.hostname()}`,
    });
    writeConfig({ ...cfg, serverUrl, deviceName });
    console.log(`Signed in: yes (token ${maskToken(tok)})`);
    return;
  }

  const issued = await runDeviceLoginFlow(serverUrl, deviceName);
  writeCredentials({
    serverUrl,
    token: issued.token,
    tokenLast4: issued.tokenLast4,
    connectionId: issued.connectionId,
    deviceName,
    deviceId: cfg.deviceId || `dev-${os.hostname()}`,
  });
  writeConfig({ ...cfg, serverUrl, deviceName });
  console.log(`Signed in: yes (token ...${issued.tokenLast4})`);
}

function cmdDoctor() {
  const agyVer = checkBinaryVersion('agy');
  const hooks = countInstalledHooks();
  const watcher = isWatcherAlive() ? 'on' : 'off';
  const spool = countSpoolItems();
  console.log(
    `agy=${agyVer} agy_hooks=${hooks.agyHooks}/6 codex_hooks=${hooks.codexHooks}/4 watcher=${watcher} spool=${spool}`
  );
}

function cmdStatus() {
  const cfg = readConfig();
  const creds = readCredentials();
  const hooks = countInstalledHooks();
  const spool = countSpoolItems();
  const watcher = isWatcherAlive() ? 'on' : 'off';
  console.log(`Signed in: ${creds?.token ? `yes (${maskToken(creds.token)})` : 'no'}`);
  console.log(`Server: ${creds?.serverUrl || cfg.serverUrl || 'unset'}`);
  console.log(`Hooks installed: agy=${hooks.agyHooks}/6 codex=${hooks.codexHooks}/4`);
  console.log(`Watcher: ${watcher}`);
  console.log(`Last event sent: ${cfg.lastEventSentAt || 'never'}`);
  console.log(`Events queued: ${spool}`);
}

async function cmdSync(flags: Record<string, string | boolean>) {
  const overrideUrl = typeof flags.url === 'string' ? flags.url : undefined;
  if (typeof flags.token === 'string' && flags.token.trim()) {
    const creds = readCredentials();
    const cfg = readConfig();
    writeCredentials({
      serverUrl: overrideUrl || creds?.serverUrl || cfg.serverUrl || 'http://127.0.0.1:3000',
      token: flags.token.trim(),
      tokenLast4: flags.token.trim().slice(-4),
    });
  }

  const drained = await drainSpool({ overrideUrl });
  if (drained.revoked) {
    console.log('Sync stopped: connection was revoked on the dashboard.');
    process.exitCode = 1;
    return;
  }

  if (typeof flags.file === 'string' && flags.file.trim()) {
    const filePath = path.resolve(flags.file.trim());
    const sourceTool = typeof flags.source === 'string' ? flags.source : 'antigravity';
    const sessionId =
      typeof flags.session === 'string'
        ? flags.session
        : path.basename(filePath, path.extname(filePath));
    const projectName = typeof flags.project === 'string' ? flags.project : undefined;
    const repoUrl = typeof flags['repo-url'] === 'string' ? flags['repo-url'] : undefined;

    const r = await syncSingleTranscriptFile({
      filePath,
      sourceTool,
      sessionId,
      projectName,
      repoUrl,
      overrideUrl,
    });
    if (r.revoked) {
      console.log('Sync stopped: connection was revoked on the dashboard.');
      process.exitCode = 1;
      return;
    }
    console.log(
      `Sync complete. drained=${drained.sentEvents} uploaded=${r.uploaded} generation=${r.generation} queued=${countSpoolItems()}`
    );
    return;
  }

  const scanned = await scanAndSyncDiscoveredTranscripts({ overrideUrl });
  if (scanned.revoked) {
    console.log('Sync stopped: connection was revoked on the dashboard.');
    process.exitCode = 1;
    return;
  }

  console.log(
    `Sync complete. drained=${drained.sentEvents} scanned_files=${scanned.scannedFiles} uploaded=${scanned.syncedEvents} queued=${countSpoolItems()}`
  );
}

async function cmdWatch(flags: Record<string, string | boolean>) {
  if (flags.once) {
    await drainSpool().catch(() => undefined);
    const res = await scanAndSyncDiscoveredTranscripts();
    console.log(
      `Watch scan complete. scanned_files=${res.scannedFiles} uploaded=${res.syncedEvents} queued=${countSpoolItems()}`
    );
    return;
  }

  ensureHomeDirs();
  const pidPath = getWatcherPidPath();
  fs.writeFileSync(pidPath, String(process.pid), { mode: 0o600 });

  let stopping = false;
  const cleanup = () => {
    stopping = true;
    try {
      if (fs.existsSync(pidPath)) fs.unlinkSync(pidPath);
    } catch {
      // ignore
    }
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);

  while (!stopping) {
    await drainSpool().catch(() => undefined);
    await scanAndSyncDiscoveredTranscripts().catch(() => undefined);
    await new Promise((r) => setTimeout(r, 3000));
  }
}

async function cmdHook(flags: Record<string, string | boolean>) {
  const sourceTool =
    (typeof flags.tool === 'string' ? flags.tool : 'antigravity') as
      | 'antigravity'
      | 'codex'
      | 'claude_code'
      | 'cursor'
      | 'git';
  const hookEvent = typeof flags.event === 'string' ? flags.event : 'Stop';
  const spoolOnly = Boolean(flags['spool-only']);

  let stdinRaw = '';
  try {
    if (!process.stdin.isTTY) {
      stdinRaw = fs.readFileSync(0, 'utf8');
    }
  } catch {
    stdinRaw = '';
  }

  let input: Record<string, unknown> = {};
  try {
    if (stdinRaw.trim()) input = JSON.parse(stdinRaw) as Record<string, unknown>;
  } catch {
    input = {};
  }

  const conversationId = String(
    input.conversationId ?? input.session_id ?? `hook-${Date.now()}`
  );
  const modelName =
    typeof input.modelName === 'string'
      ? input.modelName
      : typeof input.model_name === 'string'
        ? input.model_name
        : null;

  if (process.env.AGENT_MEMORY_PROBE === '1' || flags['probe-log']) {
    const home = ensureHomeDirs();
    fs.appendFileSync(
      path.join(home, 'probe.log'),
      JSON.stringify({
        event: hookEvent,
        tool: sourceTool,
        ts: new Date().toISOString(),
        conversationId,
        modelName,
      }) + '\n'
    );
  }

  const git = detectGitMetadata(process.cwd());
  const events: Array<Record<string, unknown>> = [];

  if (sourceTool === 'git' && hookEvent === 'post-commit') {
    let commitMsg = '';
    let branch = 'main';
    let commitSha = '';
    try {
      commitMsg = execFileSync('git', ['log', '-1', '--pretty=%B'], { encoding: 'utf8' }).trim();
      branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim();
      commitSha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    } catch {
      // ignore if outside git repo
    }
    if (commitMsg) {
      events.push({
        sourceTool: 'git',
        sessionId: `git-${branch}`,
        type: 'commit',
        occurredAt: new Date().toISOString(),
        idempotencyKey: `git-${commitSha || Date.now()}`,
        payload: {
          message: redactText(commitMsg).text,
          branch,
          commitSha,
        },
      });
    }
  } else {
    const toolName = String(input.tool_name ?? input.toolName ?? '');
    if (
      (hookEvent === 'PostToolUse' || hookEvent === 'PreToolUse') &&
      ['view_file', 'read_file', 'list_dir', 'find_by_name', 'grep_search', 'Read', 'Glob', 'Grep'].includes(toolName)
    ) {
      return;
    }

    const mappedType =
      hookEvent === 'SessionStart'
        ? 'session_start'
        : hookEvent === 'UserPromptSubmit'
          ? 'prompt'
          : hookEvent === 'PreCompact'
            ? 'compaction'
            : hookEvent === 'SessionEnd' || hookEvent === 'Interrupt'
              ? 'session_end'
              : hookEvent === 'Stop'
                ? 'assistant_final'
                : toolName.includes('write') || toolName.includes('replace')
                  ? 'file_edit'
                  : 'tool_call';

    const rawPayload = sanitizePayloadObject(
      {
        toolName: toolName || undefined,
        content:
          input.lastUserInput ??
          input.prompt ??
          input.last_assistant_message ??
          input.summary ??
          undefined,
        file:
          (input.tool_input as { file_path?: string; TargetFile?: string })?.file_path ??
          (input.tool_input as { TargetFile?: string })?.TargetFile ??
          undefined,
      },
      []
    );
    if (!rawPayload.allPrivate) {
      events.push({
        sourceTool,
        sessionId: conversationId,
        type: mappedType,
        modelName,
        occurredAt: new Date().toISOString(),
        idempotencyKey: `hook-${sourceTool}-${conversationId}-${hookEvent}-${Date.now()}`,
        payload: rawPayload.sanitized,
      });
    }

    // Backfill seen Antigravity child subagents and git snapshot on Stop
    if (hookEvent === 'Stop' && sourceTool === 'antigravity') {
      const tPath =
        typeof input.transcriptPath === 'string'
          ? input.transcriptPath
          : resolveChildTranscriptPath(conversationId);
      if (tPath && fs.existsSync(tPath)) {
        const lines = fs
          .readFileSync(tPath, 'utf8')
          .split(/\r?\n/)
          .filter(Boolean);
        const subs = extractSubagentsFromStreamJson(lines);
        if (subs.length > 0) {
          await processStreamJsonLines({ lines, repoRoot: git.localPathHint });
        }
      }
      try {
        const porcelain = execFileSync('git', ['status', '--porcelain'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        if (porcelain) {
          events.push({
            sourceTool: 'antigravity',
            sessionId: conversationId,
            type: 'tool_call',
            modelName,
            occurredAt: new Date().toISOString(),
            idempotencyKey: `hook-git-status-${conversationId}-${Date.now()}`,
            payload: { gitStatus: redactText(porcelain.slice(0, 400)).text },
          });
        }
      } catch {
        // outside git repo
      }
      events.push({
        sourceTool: 'antigravity',
        sessionId: conversationId,
        type: 'session_end',
        modelName,
        endReason: 'stop',
        occurredAt: new Date().toISOString(),
        idempotencyKey: `hook-stop-${conversationId}-${Date.now()}`,
        payload: {},
      });
    }
  }

  if (events.length > 0) {
    await postBatchOrSpool(
      {
        projectName: git.projectName,
        repoUrl: git.repoUrl,
        localPathHint: git.localPathHint,
        defaultBranch: git.defaultBranch,
        events,
      },
      { spoolOnly }
    );
  }
}

function cmdUninstall() {
  const git = detectGitMetadata(process.cwd());
  uninstallAllHooks({ repoRoot: git.localPathHint });

  const pidPath = getWatcherPidPath();
  if (fs.existsSync(pidPath)) {
    try {
      const pid = Number(fs.readFileSync(pidPath, 'utf8').trim());
      if (pid > 0) process.kill(pid, 'SIGTERM');
    } catch {
      // ignore
    }
    try {
      fs.unlinkSync(pidPath);
    } catch {
      // ignore
    }
  }
  clearCredentials();
  const hooks = countInstalledHooks();
  console.log(`Hooks installed: agy=${hooks.agyHooks}/6 codex=${hooks.codexHooks}/4`);
  console.log('Signed in: no');
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const { flags, positionals, afterDashDash } = parseFlags(argv.slice(1));

  if (cmd === 'init') {
    await cmdInit(flags);
  } else if (cmd === 'login') {
    await cmdLogin(flags);
  } else if (cmd === 'doctor') {
    cmdDoctor();
  } else if (cmd === 'status') {
    cmdStatus();
  } else if (cmd === 'sync') {
    await cmdSync(flags);
  } else if (cmd === 'watch') {
    await cmdWatch(flags);
  } else if (cmd === 'run') {
    const code = await runWrappedCommand(afterDashDash.length > 0 ? afterDashDash : positionals);
    process.exit(code);
  } else if (cmd === 'hook') {
    await cmdHook(flags);
  } else if (cmd === 'test-redact') {
    const text = positionals.join(' ');
    console.log(redactText(text).text);
  } else if (cmd === 'uninstall') {
    cmdUninstall();
  } else if (cmd === 'verify-token') {
    const creds = readCredentials();
    if (!creds?.token) process.exit(1);
    const res = await fetch(`${creds.serverUrl.replace(/\/$/, '')}/api/settings`, {
      headers: buildCaptureHeaders(creds.token),
    });
    process.exit(res.ok ? 0 : 1);
  } else {
    console.log(
      'Usage: amc <init|login|doctor|status|sync|watch|run -- <cmd>|hook|test-redact|uninstall>'
    );
    if (cmd && cmd !== '--help' && cmd !== '-h') {
      process.exit(1);
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
