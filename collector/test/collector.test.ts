import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { scanCodexSessions } from '../src/codex.js';
import {
  countQueuedEvents,
  loadState,
  saveConfig,
  saveState,
} from '../src/config.js';
import { filterAndNormalizeEvents, type RawCollectorEvent } from '../src/filter.js';
import { collectNewGitCommits, detectRepoInfo } from '../src/git.js';
import {
  countInstalledClaudeHooks,
  extractClaudeHookBatch,
  installClaudeHooks,
  uninstallClaudeHooks,
} from '../src/hooks.js';
import { redactText } from '../src/redact.js';
import { flushQueue, sendOrQueueBatch } from '../src/transport.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env.AGENT_MEMORY_COLLECTOR_HOME;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Secret Redaction (15+ patterns)', () => {
  const secretCases: Array<[string, string, string]> = [
    ['OpenAI legacy sk-', 'my key is sk-test123abc456def and token', 'sk-test123abc456def'],
    ['OpenAI proj key', 'OPENAI_KEY sk-proj-abcdEFGH1234567890', 'sk-proj-abcdEFGH1234567890'],
    ['Anthropic key', 'key=sk-ant-api03-abcdef1234567890', 'sk-ant-api03-abcdef1234567890'],
    ['Stripe live sk_live_', 'use sk_live_51AbCdEfGhIjKlMnOp123', 'sk_live_51AbCdEfGhIjKlMnOp123'],
    ['Stripe test pk_test_', 'pub pk_test_YWRlcXVhdGUtYWRkZXItNjM0NC5jbGVyay5hY2NvdW50cy5kZXYk', 'pk_test_YWRlcXVhdGUtYWRkZXItNjM0NC5jbGVyay5hY2NvdW50cy5kZXYk'],
    ['GitHub ghp_', 'token ghp_abcdefghijklmnop1234', 'ghp_abcdefghijklmnop1234'],
    ['GitHub fine-grained PAT', 'pat github_pat_11ABCDEF0123456789_xyz9876543210', 'github_pat_11ABCDEF0123456789_xyz9876543210'],
    ['AWS Access Key AKIA', 'aws=AKIAIOSFODNN7EXAMPLE', 'AKIAIOSFODNN7EXAMPLE'],
    ['Slack xoxb-', 'slack xoxb-123456789012-1234567890123-abcdef123456', 'xoxb-123456789012-1234567890123-abcdef123456'],
    ['Google AIza key', 'maps AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe', 'AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe'],
    ['Bearer token', 'Authorization: Bearer my_super_secret_bearer_token_9876', 'my_super_secret_bearer_token_9876'],
    ['Basic auth header', 'Authorization: Basic dXNlcjpwYXNzMTIzNDU2Nzg=', 'dXNlcjpwYXNzMTIzNDU2Nzg='],
    ['JWT token', 'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEyMyJ9.sIgNaTuRe_12345678', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEyMyJ9.sIgNaTuRe_12345678'],
    ['Postgres URL password', 'postgresql://neonuser:Sup3rS3cretPass@ep-test.neon.tech/neondb', 'Sup3rS3cretPass'],
    ['HTTPS URL password', 'https://oauth2:gh_secret_pass_99@github.com/org/repo.git', 'gh_secret_pass_99'],
    ['.env SECRET_KEY line', 'MY_CUSTOM_SECRET=ultra_secret_value_here', 'ultra_secret_value_here'],
    ['.env export PASSWORD line', 'export DB_PASSWORD="top-secret-db-pass"', 'top-secret-db-pass'],
    ['PEM Private Key', '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtoken\n-----END RSA PRIVATE KEY-----', 'MIIEowIBAAKCAQEAtoken'],
    ['Webhook whsec_ secret', 'signing whsec_abcdefghijklmnop12345678', 'whsec_abcdefghijklmnop12345678'],
    ['Neon napi_ secret', 'neon napi_1234567890abcdef123456', 'napi_1234567890abcdef123456'],
  ];

  it.each(secretCases)('redacts %s', (_label, input, rawSecret) => {
    const out = redactText(input);
    expect(out).not.toContain(rawSecret);
    expect(out).toContain('[REDACTED]');
  });

  it('matches exact Check 2a CLI redaction output', () => {
    expect(
      redactText('my key is sk-test123abc456def and token ghp_abcdefghijklmnop1234')
    ).toBe('my key is [REDACTED] and token [REDACTED]');
  });

  it('preserves benign code identifiers containing sk- substring like disk-space', () => {
    expect(redactText('Check disk-space usage on src/hooks.ts')).toBe(
      'Check disk-space usage on src/hooks.ts'
    );
  });
});

describe('Noise Filter, Prompt Truncation & File Edit Merging', () => {
  it('drops reads/lists/searches, truncates prompts to 500 chars, and merges 20 edits into one event', () => {
    const longPrompt = 'Implement OAuth PKCE capture pipeline. '.repeat(25) + 'sk-secretkey12345678';
    const raw: RawCollectorEvent[] = [
      { source: 'claude_code', sessionId: 's1', eventType: 'prompt', content: longPrompt },
      { source: 'claude_code', sessionId: 's1', toolName: 'Read', content: 'src/index.ts' },
      { source: 'claude_code', sessionId: 's1', toolName: 'LS', content: 'src/' },
      { source: 'claude_code', sessionId: 's1', toolName: 'Glob', content: '**/*.ts' },
      { source: 'claude_code', sessionId: 's1', toolName: 'Grep', content: 'TODO' },
      { source: 'claude_code', sessionId: 's1', toolName: 'Bash', command: 'ls -la', commandStatus: 'pass', content: 'ls -la' },
      ...Array.from({ length: 20 }, (_, idx) => ({
        source: 'claude_code' as const,
        sessionId: 's1',
        toolName: 'Edit',
        filePath: 'src/app.ts',
        content: `Edit #${idx + 1} on src/app.ts`,
      })),
      {
        source: 'claude_code',
        sessionId: 's1',
        toolName: 'Bash',
        eventType: 'command',
        command: 'npm test',
        commandStatus: 'fail',
        content: 'npm test -> AssertionError',
      },
      {
        source: 'claude_code',
        sessionId: 's1',
        eventType: 'note',
        isFinalMessage: true,
        content: 'AI final message: updated app.ts\nTODO: fix failing test in tests/app.test.ts',
      },
    ];

    const filtered = filterAndNormalizeEvents(raw);
    const promptEvents = filtered.filter((e) => e.eventType === 'prompt');
    expect(promptEvents).toHaveLength(1);
    expect(promptEvents[0].content.length).toBeLessThanOrEqual(500);
    expect(promptEvents[0].content).not.toContain('sk-secretkey12345678');

    // Reads, LS, Glob, Grep, and `ls -la` dropped; 20 edits collapsed into ONE file_edit
    const edits = filtered.filter((e) => e.eventType === 'file_edit');
    expect(edits).toHaveLength(1);
    expect(edits[0].filePath).toBe('src/app.ts');
    expect(edits[0].content).toContain('20 edits');

    const cmds = filtered.filter((e) => e.eventType === 'command');
    expect(cmds).toHaveLength(1);
    expect(cmds[0].content).toContain('failed');
  });
});

describe('Claude Hooks Install / Uninstall & Offline Queue', () => {
  it('installs 6 hooks preserving user hooks and cleanly uninstalls to 0', () => {
    const dir = makeTempDir('am-hooks-');
    const settingsPath = path.join(dir, 'settings.json');
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: 'echo user-hook' }] }],
        },
      })
    );

    const installed = installClaudeHooks(settingsPath, '/tmp/fake/cli.js');
    expect(installed).toBe(6);
    expect(countInstalledClaudeHooks(settingsPath)).toBe(6);

    const remaining = uninstallClaudeHooks(settingsPath);
    expect(remaining).toBe(0);
    const after = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    expect(after.hooks.Stop).toHaveLength(1);
    expect(after.hooks.Stop[0].hooks[0].command).toBe('echo user-hook');
  });

  it('queues events when offline and flushes queue back to 0 when server returns', async () => {
    const home = makeTempDir('am-queue-');
    process.env.AGENT_MEMORY_COLLECTOR_HOME = home;

    // Reserve an unused closed port so connection fails deterministically offline
    const tempSrv = http.createServer();
    await new Promise<void>((r) => tempSrv.listen(0, '127.0.0.1', r));
    const port = (tempSrv.address() as { port: number }).port;
    await new Promise<void>((r) => tempSrv.close(() => r()));

    const config = {
      serverUrl: `http://127.0.0.1:${port}`,
      token: 'test-token-123',
    };
    saveConfig(config);
    const state = loadState();
    saveState(state);

    const batch = extractClaudeHookBatch(
      'UserPromptSubmit',
      {
        session_id: 'sess-offline',
        cwd: home,
        prompt: 'Fix offline retry with ghp_abcdefghijklmnop1234',
      },
      state
    );

    const sendRes = await sendOrQueueBatch(config, state, {
      source: 'claude_code',
      sessionId: batch.sessionId,
      sessionEnded: false,
      project: batch.project,
      events: batch.events,
    });

    expect(sendRes.sent).toBe(false);
    expect(sendRes.queued).toBe(true);
    expect(countQueuedEvents()).toBeGreaterThan(0);

    // Bring server back online
    const receivedBodies: unknown[] = [];
    const liveSrv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => liveSrv.listen(port, '127.0.0.1', r));
    try {
      const flushRes = await flushQueue(config, loadState());
      expect(flushRes.remainingBatches).toBe(0);
      expect(countQueuedEvents()).toBe(0);
      expect(JSON.stringify(receivedBodies)).not.toContain('ghp_abcdefghijklmnop1234');
      expect(JSON.stringify(receivedBodies)).toContain('[REDACTED]');
    } finally {
      await new Promise<void>((r) => liveSrv.close(() => r()));
    }
  });
});

describe('Codex JSONL Parser & Git Commit Collector', () => {
  it('parses Codex session files defensively, ignores malformed lines, and reads git commits', () => {
    const tmp = makeTempDir('am-codex-git-');
    const repoDir = path.join(tmp, 'my-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/test/my-repo.git'], {
      cwd: repoDir,
    });
    fs.writeFileSync(path.join(repoDir, 'index.ts'), 'export const x = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'Initial setup commit'], { cwd: repoDir });

    const info = detectRepoInfo(repoDir);
    expect(info?.repoUrl).toBe('https://github.com/test/my-repo');
    expect(info?.name).toBe('my-repo');

    const codexDir = path.join(tmp, 'codex-sessions', '2026', '12', '05');
    fs.mkdirSync(codexDir, { recursive: true });
    const sessionFile = path.join(codexDir, 'rollout-2026-12-05T10-00-00-abc.jsonl');
    const lines = [
      JSON.stringify({ type: 'session_meta', payload: { id: 'codex-sess-1', cwd: repoDir } }),
      '{corrupt json line that must not crash parser',
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Update auth token sk-secret9988776655' }],
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          name: 'apply_patch',
          input: '*** Update File: index.ts\n@@\n+export const y = 2;',
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'unknown_future_codex_event', foo: 'bar' },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Updated index.ts\nNext step: add unit test' }],
        },
      }),
    ];
    fs.writeFileSync(sessionFile, lines.join('\n') + '\n');

    const home = makeTempDir('am-codex-home-');
    process.env.AGENT_MEMORY_COLLECTOR_HOME = home;
    const state = loadState();
    const batches = scanCodexSessions(path.join(tmp, 'codex-sessions'), state);

    expect(batches).toHaveLength(1);
    expect(batches[0].project?.name).toBe('my-repo');
    expect(JSON.stringify(batches[0])).not.toContain('sk-secret9988776655');
    expect(batches[0].events.some((e) => e.eventType === 'file_edit' && e.filePath === 'index.ts')).toBe(
      true
    );
    expect(batches[0].events.some((e) => e.eventType === 'commit')).toBe(true);

    // Re-scanning unchanged file yields 0 batches (incremental cursor works)
    const secondPass = scanCodexSessions(path.join(tmp, 'codex-sessions'), state);
    expect(secondPass).toHaveLength(0);

    // Standalone git commit reader picks up new commit only
    fs.writeFileSync(path.join(repoDir, 'index.ts'), 'export const y = 3;\n');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'Add y constant'], { cwd: repoDir });
    const gitRes = collectNewGitCommits(repoDir, state.gitCursors[repoDir]);
    expect(gitRes.events).toHaveLength(1);
    expect(gitRes.events[0].content).toContain('Add y constant');
  });
});
