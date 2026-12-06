import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildLineIdempotencyKey,
  commitCursor,
  readCursor,
  readIncrementalJsonl,
  withSessionLock,
} from '../src/cursor';
import {
  countInstalledHooks,
  getAgyHooksPath,
  installAllHooks,
  uninstallAllHooks,
} from '../src/hooks';
import { shouldIgnorePath } from '../src/ignore';
import { parseJsonlLinesToEvents } from '../src/parsers';
import { redactText } from '../src/redact';
import { processStreamJsonLines } from '../src/run';
import { countSpoolItems, enqueueSpoolBatch, listSpoolBatches } from '../src/spool';
import { drainSpool, postBatchOrSpool } from '../src/upload';
import { syncSingleTranscriptFile } from '../src/watch';
import { writeCredentials } from '../src/config';
import { shouldSkipPrompt } from '../src/hooks/prompt-recall';

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-test-'));
  tempDirs.push(dir);
  process.env.AGENT_MEMORY_HOME = path.join(dir, '.agent-memory');
  process.env.HOME = dir;
  process.env.CODEX_HOME = path.join(dir, '.codex');
  return dir;
}

afterEach(() => {
  delete process.env.AGENT_MEMORY_HOME;
  delete process.env.AMC_BASE_URL;
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('amc collector CLI & pipeline', () => {
  it('redacts >=15 secret types while preserving placeholders and all-private turns', () => {
    const cases: Array<[string, string]> = [
      ['sk-proj-AAAAAAAAAAAAAAAAAAAA', '[REDACTED:api_key]'],
      ['sk-ant-BBBBBBBBBBBBBBBBBBBB', '[REDACTED:api_key]'],
      ['sk-test1234567890abcdef', '[REDACTED:api_key]'],
      ['pk_live_1234567890abcdef', '[REDACTED:api_key]'],
      ['ghp_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', '[REDACTED:github_token]'],
      ['github_pat_11AAAAAA00000000000000', '[REDACTED:github_token]'],
      ['xoxb-1234567890-abcdef12345', '[REDACTED:slack_token]'],
      ['xapp-1-A12345-67890-abcdef1234', '[REDACTED:slack_token]'],
      ['AKIAABCDEFGHIJKLMNOP', '[REDACTED:aws_key]'],
      ['ASIAABCDEFGHIJKLMNOP', '[REDACTED:aws_key]'],
      ['Bearer abcdefghijklmnopqrst', 'Bearer [REDACTED:bearer_token]'],
      ['postgres://u:pw123456@h/db', 'postgres://[REDACTED:url_credentials]@h/db'],
      ['STRIPE_SECRET=secretvalue12345', 'STRIPE_SECRET=[REDACTED:env_secret]'],
      ['sm_1234567890abcdef', '[REDACTED:memory_key]'],
      ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.sig12345', '[REDACTED:jwt]'],
      ['-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----', '[REDACTED:private_key]'],
    ];

    for (const [input, expected] of cases) {
      const r = redactText(input);
      expect(r.text).toBe(expected);
      expect(r.totalRedactions).toBeGreaterThanOrEqual(1);
    }

    expect(redactText('disk-space check <YOUR_API_KEY> ${SECRET_KEY}').totalRedactions).toBe(0);
    const priv = redactText('<private>internal secret sk-proj-1234567890abcdef</private>');
    expect(priv.allPrivate).toBe(true);
    expect(priv.text).toBe('[REDACTED:private]');
  });

  it('tracks byte offset cursor, skips half-written lines, resets generation on rewrite, and uses locks', async () => {
    const dir = makeTempHome();
    const transcript = path.join(dir, 'transcript.jsonl');
    const l1 = JSON.stringify({ type: 'prompt', content: 'first prompt' }) + '\n';
    const l2Partial = '{"type":"file_edit","file":"src/a.ts"';
    fs.writeFileSync(transcript, l1 + l2Partial);

    await withSessionLock('agy_s1', async () => {
      const first = readIncrementalJsonl(transcript, 'antigravity', 's1', 'http://dest');
      expect(first.lines.length).toBe(1);
      expect(first.generation).toBe(0);
      commitCursor('antigravity', 's1', 'http://dest', first.nextState);

      // Append remaining part of line 2
      fs.appendFileSync(transcript, '}\n');
      const second = readIncrementalJsonl(transcript, 'antigravity', 's1', 'http://dest');
      expect(second.lines.length).toBe(1);
      expect(second.generation).toBe(0);
      commitCursor('antigravity', 's1', 'http://dest', second.nextState);

      // Rewrite transcript -> generation becomes 1
      fs.writeFileSync(transcript, JSON.stringify({ type: 'prompt', content: 'rewritten' }) + '\n');
      const rewritten = readIncrementalJsonl(transcript, 'antigravity', 's1', 'http://dest');
      expect(rewritten.generation).toBe(1);
      expect(rewritten.lines.length).toBe(1);
      expect(readCursor('antigravity', 's1', 'http://dest')?.offset).toBeGreaterThan(0);
    });

    const k1 = buildLineIdempotencyKey('antigravity', 's1', 0, 0, 0);
    const k2 = buildLineIdempotencyKey('antigravity', 's1', 1, 0, 0);
    expect(k1).not.toBe(k2);
  });

  it('spools events offline and drains them only advancing cursor on HTTP 2xx', async () => {
    const dir = makeTempHome();
    writeCredentials({
      serverUrl: 'http://127.0.0.1:9',
      token: 'amc_test_token',
      tokenLast4: 'oken',
    });

    const transcript = path.join(dir, 't.jsonl');
    fs.writeFileSync(
      transcript,
      JSON.stringify({ type: 'prompt', content: 'hello offline spool test' }) + '\n'
    );

    const resOffline = await syncSingleTranscriptFile({
      filePath: transcript,
      sourceTool: 'antigravity',
      sessionId: 'ses-off',
      projectName: 'test-proj',
      overrideUrl: 'http://127.0.0.1:9',
    });
    expect(resOffline.spooled).toBe(true);
    expect(countSpoolItems()).toBe(1);
    expect(readCursor('antigravity', 'ses-off', 'http://127.0.0.1:9')).toBeNull();

    // Start local server returning 200
    const received: unknown[] = [];
    const srv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, projectId: 'proj-1' }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;

    try {
      const drained = await drainSpool({ overrideUrl: `http://127.0.0.1:${port}` });
      expect(drained.sentEvents).toBe(1);
      expect(countSpoolItems()).toBe(0);
      expect(received.length).toBe(1);
      // Cursor now committed after 2xx
      expect(readCursor('antigravity', 'ses-off', 'http://127.0.0.1:9')?.offset).toBeGreaterThan(0);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }

    // Spool batch direct helper sanity
    enqueueSpoolBatch({ events: [{ type: 'prompt', content: 'queued' }] });
    expect(listSpoolBatches().length).toBe(1);

    const batchRes = await postBatchOrSpool(
      { events: [{ type: 'prompt', content: 'spool-only' }] },
      { spoolOnly: true }
    );
    expect(batchRes.spooled).toBe(true);
  });

  it('installs and uninstalls Antigravity (6) + Codex (4) hooks and respects ignore/noise filters', async () => {
    const dir = makeTempHome();
    fs.mkdirSync(path.join(dir, '.agent-memory'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.agent-memory', 'ignore'), '.env.prod\nsecrets/*.key\n');

    expect(shouldIgnorePath('app/.env.prod', ['.env.prod', 'secrets/*.key'])).toBe(true);
    expect(shouldIgnorePath('src/index.ts', ['.env.prod'])).toBe(false);

    const inst = installAllHooks({ repoRoot: dir });
    expect(inst.agyInstalled).toBe(6);
    expect(inst.codexInstalled).toBe(4);
    expect(fs.existsSync(getAgyHooksPath())).toBe(true);
    expect(countInstalledHooks()).toEqual({ agyHooks: 6, codexHooks: 4 });

    // Unrecognized + read noise lines should be skipped cleanly without throwing
    const parsed = parseJsonlLinesToEvents({
      lines: [
        'not valid json {',
        JSON.stringify({ kind: 'step_update', toolName: 'view_file', file: 'src/a.ts' }),
        JSON.stringify({ type: 'session_meta', payload: { id: 'codex-1', cwd: dir } }),
        JSON.stringify({
          type: 'response_item',
          payload: { role: 'user', content: 'Implement auth guard' },
        }),
        JSON.stringify({
          kind: 'step_update',
          toolName: 'replace_file_content',
          file: '.env.prod',
          content: 'LEAK=12345678',
          modelName: 'gemini-3-pro',
        }),
      ],
      defaultSourceTool: 'antigravity',
      defaultSessionId: 's1',
      generation: 0,
      offsetStart: 0,
      repoRoot: dir,
    });
    expect(parsed.errorLines).toBe(1);
    expect(parsed.events.length).toBe(3); // view_file dropped; .env.prod content stripped
    const envEdit = parsed.events[2] as { payload: Record<string, unknown> };
    expect(envEdit.payload.content).toBeUndefined();

    expect(shouldSkipPrompt('hi')).toBe(true);
    expect(shouldSkipPrompt('/help command')).toBe(true);
    expect(shouldSkipPrompt('How did we configure database migrations?')).toBe(false);

    uninstallAllHooks({ repoRoot: dir });
    expect(countInstalledHooks()).toEqual({ agyHooks: 0, codexHooks: 0 });
  });

  it('backfills subagent child transcripts from agy stream-json under amc run', async () => {
    const dir = makeTempHome();
    const childTranscript = path.join(dir, 'child-transcript.jsonl');
    fs.writeFileSync(
      childTranscript,
      [
        JSON.stringify({ type: 'prompt', content: 'Inspect schema.ts for columns' }),
        JSON.stringify({ type: 'file_edit', file: 'NOTES.md' }),
      ].join('\n') + '\n'
    );

    const streamLines = [
      JSON.stringify({ kind: 'init', conversationId: 'agy-parent-1', modelName: 'gemini-3-pro' }),
      JSON.stringify({
        kind: 'step_update',
        toolName: 'invoke_subagent',
        subagent_info: {
          subagents: [
            {
              conversation_id: 'agy-child-1',
              type_name: 'research',
              role: 'Researcher',
              log_uri: childTranscript,
            },
          ],
        },
      }),
      JSON.stringify({ kind: 'result', content: 'Completed summary and wrote NOTES.md' }),
    ];

    const res = await processStreamJsonLines({
      lines: streamLines,
      repoRoot: dir,
      exitCode: 0,
      overrideUrl: 'http://127.0.0.1:9',
    });

    expect(res.parentSessionId).toBe('agy-parent-1');
    expect(res.childSessionIds).toEqual(['agy-child-1']);
    expect(res.eventsPrepared).toBeGreaterThanOrEqual(6);
    const batches = listSpoolBatches();
    expect(batches[0].payload.events.some((e) => e.sessionId === 'agy-child-1' && e.isSubagent === true && e.parentSessionId === 'agy-parent-1')).toBe(true);
  });
});
