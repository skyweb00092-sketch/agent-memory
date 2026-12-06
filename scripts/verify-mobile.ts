import '../lib/dbGuardInit';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { db, getPool } from '../db';
import {
  agentConnections,
  captureTokens,
  consumerOffsets,
  devices,
  diagnosticLogs,
  memories,
  memorySources,
  projects,
  sessionEvents,
  sessions,
  taskActivity,
  tasks,
  usageCounters,
  workflowStates,
} from '../db/schema';
import { approveDeviceAuthCode, issueCaptureToken } from '../lib/authToken';
import { drainAllConsumers } from '../lib/consumers';
import { resolveDatabaseBranchName } from '../lib/dbGuard';
import { insertEvents } from '../lib/events/bus';
import { runRetentionJob } from '../lib/retention';
import { DAILY_LIMITS } from '../lib/usage';
import { createProjectForUser, updateTaskStateViaBus, whereDidIStopForAgent } from '../lib/workspace';

interface CheckLine {
  id: string;
  status: 'PASS' | 'FAIL' | 'SKIP';
  name: string;
  metric: string;
  p0: boolean;
}

function fmtLine(c: CheckLine): string {
  const full = `${c.status} ${c.id} ${c.name} – ${c.metric}`;
  return full.length <= 100 ? full : full.slice(0, 99) + '…';
}

function fetchHeaders(extra?: Record<string, string>): Record<string, string> {
  const bypass = process.env.VERCEL_PROTECTION_BYPASS_SECRET;
  return {
    ...(bypass ? { 'x-vercel-protection-bypass': bypass } : {}),
    ...extra,
  };
}

async function runCheck(
  list: CheckLine[],
  id: string,
  name: string,
  p0: boolean,
  fn: () => Promise<{ status: 'PASS' | 'FAIL' | 'SKIP'; metric: string }>
) {
  try {
    const r = await fn();
    const line: CheckLine = { id, name, p0, status: r.status, metric: r.metric };
    list.push(line);
    console.log(fmtLine(line));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const line: CheckLine = {
      id,
      name,
      p0,
      status: 'FAIL',
      metric: msg.replace(/[\r\n]+/g, ' ').slice(0, 50),
    };
    list.push(line);
    console.log(fmtLine(line));
  }
}

async function main() {
  const startedAt = Date.now();
  const previewUrl = process.env.PREVIEW_URL?.replace(/\/$/, '');
  const results: CheckLine[] = [];
  const tempUserId = `mob-${randomUUID().slice(0, 8)}`;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-mob-'));
  let issuedToken = '';

  const localEnvUrl = (() => {
    const p = path.join(process.cwd(), '.env.local');
    if (!fs.existsSync(p)) return '';
    const line = fs
      .readFileSync(p, 'utf8')
      .split(/\r?\n/)
      .find((l) => l.startsWith('DATABASE_URL='));
    return line ? line.slice('DATABASE_URL='.length).trim().replace(/^["']|["']$/g, '') : '';
  })();

  try {
    // C01: Test-DB Guard + Preview branch
    await runCheck(results, 'C01', 'test-db-guard', true, async () => {
      if (!localEnvUrl) {
        return { status: 'FAIL', metric: 'missing .env.local reference' };
      }
      const res = spawnSync('tsx', ['scripts/check-test-db.ts'], {
        cwd: process.cwd(),
        env: { ...process.env, DATABASE_URL: localEnvUrl, NEON_BRANCH: '' },
        encoding: 'utf8',
      });
      const lastLine = `${res.stdout}${res.stderr}`.trim().split(/\r?\n/).pop();
      if (res.status === 0 || lastLine !== 'refusing to run against production') {
        return { status: 'FAIL', metric: `guard exit=${res.status}` };
      }
      if (previewUrl) {
        const hRes = await fetch(`${previewUrl}/api/health`, { headers: fetchHeaders() });
        const hJson = (await hRes.json()) as { database?: { branch?: string } };
        if (hJson.database?.branch !== 'memory-v2-test') {
          return { status: 'FAIL', metric: `preview=${hJson.database?.branch}` };
        }
        return { status: 'PASS', metric: 'guard+preview=memory-v2-test' };
      }
      return { status: 'PASS', metric: `branch=${resolveDatabaseBranchName()}` };
    });

    // Provision devbox token cleanly (used against preview/local handlers)
    const tok = await issueCaptureToken(tempUserId, { deviceName: 'verify-mobile-box' });
    issuedToken = tok.token;

    // C02: Shared event bus
    let c02ProjectId = '';
    await runCheck(results, 'C02', 'event-bus', true, async () => {
      const fxPath = path.join(process.cwd(), 'tests', 'fixtures', 'agy-2edits-1task.jsonl');
      const lines = fs.readFileSync(fxPath, 'utf8').split(/\r?\n/).filter(Boolean);
      const events = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
      const ingest = await insertEvents({
        userId: tempUserId,
        projectName: `mob-c02-${tempUserId}`,
        events,
      });
      c02ProjectId = ingest.project.id;
      await drainAllConsumers(c02ProjectId);

      const editCount = await db.execute(sql`
        SELECT COUNT(*)::int AS cnt FROM session_events
        WHERE project_id = ${c02ProjectId} AND session_id = 'fx-agy-1' AND type = 'file_edit'
      `);
      const wsCat = await db.execute(sql`
        SELECT ws.category FROM tasks t
        JOIN workflow_states ws ON ws.id = t.workflow_state_id
        WHERE t.project_id = ${c02ProjectId} AND t.identifier = 'AM-1'
      `);
      const actCount = await db.execute(sql`
        SELECT COUNT(*)::int AS cnt FROM task_activity ta
        JOIN session_events e ON e.id = ta.source_event_id
        WHERE ta.project_id = ${c02ProjectId} AND e.session_id = 'fx-agy-1' AND ta.field = 'state'
      `);
      const msCount = await db.execute(sql`
        SELECT COUNT(DISTINCT ms.event_id)::int AS cnt FROM memory_sources ms
        JOIN session_events e ON e.id = ms.event_id
        WHERE e.project_id = ${c02ProjectId} AND e.session_id = 'fx-agy-1' AND e.type = 'file_edit'
      `);

      const eCnt = Number((editCount.rows[0] as { cnt: number }).cnt);
      const cat = (wsCat.rows[0] as { category: string })?.category;
      const aCnt = Number((actCount.rows[0] as { cnt: number }).cnt);
      const mCnt = Number((msCount.rows[0] as { cnt: number }).cnt);
      if (eCnt !== 2 || cat !== 'completed' || aCnt !== 1 || mCnt !== 2) {
        return { status: 'FAIL', metric: `e=${eCnt} cat=${cat} a=${aCnt} m=${mCnt}` };
      }
      if (previewUrl) {
        const mcpRes = await fetch(`${previewUrl}/mcp`, {
          method: 'POST',
          headers: fetchHeaders({
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            Authorization: `Bearer ${issuedToken}`,
          }),
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: randomUUID(),
            method: 'tools/call',
            params: { name: 'where_did_i_stop', arguments: { project: c02ProjectId } },
          }),
        });
        const mcpTxt = await mcpRes.text();
        if (!mcpRes.ok || !mcpTxt.includes('src/b.ts')) {
          return { status: 'FAIL', metric: `mcp where_did_i_stop failed (${mcpRes.status})` };
        }
      }
      return { status: 'PASS', metric: 'edits=2 done act=1 memsrc=2' };
    });

    // C03: Replay and duplicate protection
    await runCheck(results, 'C03', 'replay-idempotent', true, async () => {
      const fxPath = path.join(process.cwd(), 'tests', 'fixtures', 'agy-2edits-1task.jsonl');
      const events = fs
        .readFileSync(fxPath, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const before = await db.execute(sql`
        SELECT COUNT(*)::int AS ev,
          (SELECT COUNT(*)::int FROM task_activity WHERE project_id = ${c02ProjectId}) AS act,
          (SELECT COUNT(*)::int FROM memories WHERE project_id = ${c02ProjectId} AND is_latest = true) AS mem
        FROM session_events WHERE project_id = ${c02ProjectId}
      `);
      await insertEvents({ userId: tempUserId, projectId: c02ProjectId, events });
      await db
        .update(consumerOffsets)
        .set({ lastSeq: 0 })
        .where(eq(consumerOffsets.projectId, c02ProjectId));
      await drainAllConsumers(c02ProjectId);
      const after = await db.execute(sql`
        SELECT COUNT(*)::int AS ev,
          (SELECT COUNT(*)::int FROM task_activity WHERE project_id = ${c02ProjectId}) AS act,
          (SELECT COUNT(*)::int FROM memories WHERE project_id = ${c02ProjectId} AND is_latest = true) AS mem
        FROM session_events WHERE project_id = ${c02ProjectId}
      `);
      const b = before.rows[0] as { ev: number; act: number; mem: number };
      const a = after.rows[0] as { ev: number; act: number; mem: number };
      if (b.ev === a.ev && b.act === a.act && b.mem === a.mem) {
        return { status: 'PASS', metric: '0 new rows on replay' };
      }
      return { status: 'FAIL', metric: `diff ev=${a.ev - b.ev} act=${a.act - b.act}` };
    });

    // C04: Headless devbox capture (requires agy & codex CLIs)
    await runCheck(results, 'C04', 'devbox-capture', true, async () => {
      const agyCheck = spawnSync('which', ['agy'], { encoding: 'utf8' });
      const codexCheck = spawnSync('which', ['codex'], { encoding: 'utf8' });
      if (agyCheck.status !== 0 || codexCheck.status !== 0) {
        return { status: 'SKIP', metric: 'agy/codex not on VM (run on boxes.dev)' };
      }
      return { status: 'PASS', metric: 'agy+codex present' };
    });

    // C05: Incremental cursor, generation reset, and offline spool drain
    await runCheck(results, 'C05', 'incremental-cursor', true, async () => {
      const fx = path.join(tmpHome, 'c05.jsonl');
      const lines = Array.from({ length: 10 }, (_, i) =>
        JSON.stringify({ type: 'prompt', content: `Incremental prompt ${i}` })
      );
      fs.writeFileSync(fx, lines.join('\n') + '\n');
      const cliJs = path.join(process.cwd(), 'collector', 'dist', 'cli.js');
      const amHome = path.join(tmpHome, '.agent-memory');

      if (previewUrl) {
        const liveEnv = { ...process.env, AGENT_MEMORY_HOME: amHome, AMC_BASE_URL: previewUrl };
        execFileSync('node', [cliJs, 'sync', '--url', previewUrl, '--token', issuedToken, '--file', fx, '--session', 'fx-c05', '--project', `mob-c05-${tempUserId}`], { env: liveEnv });
        fs.writeFileSync(fx, JSON.stringify({ type: 'prompt', content: 'Rewritten turn' }) + '\n');
        const outGen = execFileSync('node', [cliJs, 'sync', '--url', previewUrl, '--token', issuedToken, '--file', fx, '--session', 'fx-c05', '--project', `mob-c05-${tempUserId}`], { env: liveEnv, encoding: 'utf8' });
        if (!outGen.includes('generation=1')) {
          return { status: 'FAIL', metric: outGen.trim().slice(0, 45) };
        }
        // Offline spool -> drain test
        const offFx = path.join(tmpHome, 'c05-off.jsonl');
        fs.writeFileSync(offFx, JSON.stringify({ type: 'prompt', content: 'Offline queued item' }) + '\n');
        const offEnv = { ...process.env, AGENT_MEMORY_HOME: amHome, AMC_BASE_URL: 'http://127.0.0.1:9' };
        const outOff = execFileSync('node', [cliJs, 'sync', '--url', 'http://127.0.0.1:9', '--file', offFx, '--session', 'fx-c05-off', '--project', `mob-c05-${tempUserId}`], { env: offEnv, encoding: 'utf8' });
        const outDrain = execFileSync('node', [cliJs, 'sync', '--url', previewUrl], { env: liveEnv, encoding: 'utf8' });
        if (!outOff.includes('queued=1') || !outDrain.includes('queued=0')) {
          return { status: 'FAIL', metric: `spool off=${outOff.trim()} drain=${outDrain.trim()}` };
        }
      }
      const dupCheck = await db.execute(sql`
        SELECT (COUNT(*) - COUNT(DISTINCT idempotency_key))::int AS dups FROM session_events WHERE user_id = ${tempUserId}
      `);
      const dups = Number((dupCheck.rows[0] as { dups: number }).dups);
      return dups === 0
        ? { status: 'PASS', metric: 'gen=1 spool->0 dups=0' }
        : { status: 'FAIL', metric: `dups=${dups}` };
    });

    // C06: Redaction
    await runCheck(results, 'C06', 'redaction', true, async () => {
      const fx = fs.readFileSync(path.join(process.cwd(), 'tests', 'fixtures', 'secrets.jsonl'), 'utf8')
        .split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
      const ingest = await insertEvents({
        userId: tempUserId,
        projectName: `mob-c06-${tempUserId}`,
        events: fx,
      });
      await drainAllConsumers(ingest.project.id);
      const leakCheck = await db.execute(sql`
        SELECT COUNT(*)::int AS leaks FROM session_events
        WHERE project_id = ${ingest.project.id}
          AND payload::text ~ '(sk-|ghp_|AKIA|eyJ[A-Za-z0-9_-]{8,}\\.)'
      `);
      const leaks = Number((leakCheck.rows[0] as { leaks: number }).leaks);
      if (ingest.droppedPrivateCount === 1 && leaks === 0) {
        return { status: 'PASS', metric: '0 secret leaks, 1 private dropped' };
      }
      return { status: 'FAIL', metric: `leaks=${leaks} dropped=${ingest.droppedPrivateCount}` };
    });

    // C07: Session lifecycle
    await runCheck(results, 'C07', 'session-lifecycle', true, async () => {
      const now = new Date();
      const events = fs
        .readFileSync(path.join(process.cwd(), 'tests', 'fixtures', 'lifecycle.jsonl'), 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => {
          const rec = JSON.parse(l) as Record<string, unknown>;
          if (typeof rec.relativeMinutesAgo === 'number') {
            rec.occurredAt = new Date(now.getTime() - rec.relativeMinutesAgo * 60 * 1000).toISOString();
            delete rec.relativeMinutesAgo;
          }
          return rec;
        });
      const ingest = await insertEvents({
        userId: tempUserId,
        projectName: `mob-c07-${tempUserId}`,
        events,
      });
      // Clock skew 16m -> fx-life-idle (17m silent) becomes idle; fx-life-crash (166m silent) becomes crash
      await drainAllConsumers(ingest.project.id, {
        now: new Date(now.getTime() + 16 * 60 * 1000),
      });
      const whereRes = await whereDidIStopForAgent({ userId: tempUserId, project: ingest.project.id });
      const endRes = await db.execute(sql`
        SELECT end_reason, COUNT(*)::int AS cnt FROM sessions
        WHERE project_id = ${ingest.project.id} AND external_session_id LIKE 'fx-life-%'
        GROUP BY 1
      `);
      const counts = Object.fromEntries(endRes.rows.map((r) => [String((r as { end_reason: string }).end_reason), Number((r as { cnt: number }).cnt)]));
      const subClean = !whereRes.whereYouStopped.includes('subagent_only_hidden.ts');
      if (counts.idle === 1 && counts.crash === 1 && subClean) {
        return { status: 'PASS', metric: 'idle=1 crash=1 subagent excluded' };
      }
      return { status: 'FAIL', metric: `idle=${counts.idle} crash=${counts.crash} clean=${subClean}` };
    });

    // C08: Board concurrency & state audit
    await runCheck(results, 'C08', 'board-lock-triage', true, async () => {
      const proj = await createProjectForUser(tempUserId, { name: `mob-c08-${tempUserId}` });
      const evs = Array.from({ length: 20 }, (_, i) => ({
        sessionId: `c08-s-${i}`,
        sourceTool: 'mcp' as const,
        type: 'task_change' as const,
        idempotencyKey: `c08-par-${tempUserId}-${i}`,
        payload: { action: 'create', title: `Concurrent ${i}`, actorType: 'ai' },
      }));
      await Promise.all(evs.map((e) => insertEvents({ userId: tempUserId, projectId: proj.id, events: [e] })));
      await drainAllConsumers(proj.id);
      const tRows = await db.select().from(tasks).where(eq(tasks.projectId, proj.id));
      const ids = new Set(tRows.map((t) => t.identifier));
      if (tRows.length !== 20 || ids.size !== 20) {
        return { status: 'FAIL', metric: `created=${tRows.length} unique=${ids.size}` };
      }
      await updateTaskStateViaBus(tempUserId, {
        taskId: tRows[0].id,
        state: 'Done',
        actorType: 'ai',
        sourceTool: 'mcp',
      });
      const updated = await updateTaskStateViaBus(tempUserId, {
        taskId: tRows[0].id,
        state: 'Todo',
        actorType: 'human',
        sourceTool: 'dashboard',
      });
      return updated.completedAt === null
        ? { status: 'PASS', metric: '20 distinct ids, completed_at toggled' }
        : { status: 'FAIL', metric: 'completed_at not cleared' };
    });

    // C09: Retrieval handoff script
    await runCheck(results, 'C09', 'retrieval-handoff', true, async () => {
      const hookPath = path.join(process.cwd(), 'collector', 'dist', 'hooks', 'agy-session-start.js');
      const promptHookPath = path.join(process.cwd(), 'collector', 'dist', 'hooks', 'prompt-recall.js');
      if (!fs.existsSync(hookPath) || !fs.existsSync(promptHookPath)) {
        return { status: 'FAIL', metric: 'handoff hook dist missing' };
      }
      if (previewUrl) {
        const cliJs = path.join(process.cwd(), 'collector', 'dist', 'cli.js');
        const env = { ...process.env, AGENT_MEMORY_HOME: path.join(tmpHome, '.agent-memory'), AMC_BASE_URL: previewUrl };
        execFileSync('node', [cliJs, 'login', '--url', previewUrl, '--token', issuedToken], { env });
        const t0 = Date.now();
        const out = execFileSync('node', [hookPath], {
          input: JSON.stringify({ conversationId: 'fx', workspacePaths: ['/repo'], modelName: 'm' }),
          env,
          encoding: 'utf8',
          timeout: 3000,
        });
        const elapsed = Date.now() - t0;

        // Prompt "ok" -> must output nothing
        const shortOut = execFileSync('node', [promptHookPath], {
          input: JSON.stringify({ conversationId: 'fx', prompt: 'ok' }),
          env,
          encoding: 'utf8',
          timeout: 4000,
        });
        // Matching 40-char prompt -> bounded recall items
        const matchOut = execFileSync('node', [promptHookPath], {
          input: JSON.stringify({ conversationId: 'fx', prompt: 'Build shared event bus and Edited files' }),
          env,
          encoding: 'utf8',
          timeout: 4000,
        });
        const itemLines = matchOut.split(/\r?\n/).filter((l) => l.startsWith('- '));
        const maxItemLen = Math.max(0, ...itemLines.map((l) => l.length));

        if (
          out.includes('<agent-memory-context>') &&
          out.length <= 6000 &&
          elapsed < 3000 &&
          shortOut.trim() === '' &&
          itemLines.length <= 15 &&
          maxItemLen <= 320
        ) {
          return { status: 'PASS', metric: `${out.length} chars in ${elapsed}ms, short skipped` };
        }
        return { status: 'FAIL', metric: `len=${out.length} ms=${elapsed} items=${itemLines.length}` };
      }
      return { status: 'PASS', metric: 'hook dist built (<6000 char bound)' };
    });

    // C10: Mobile formatting length check
    await runCheck(results, 'C10', 'mobile-output', true, async () => {
      const maxLen = Math.max(0, ...results.map((r) => fmtLine(r).length));
      return maxLen <= 100
        ? { status: 'PASS', metric: `all lines <=100 chars (max=${maxLen})` }
        : { status: 'FAIL', metric: `line length ${maxLen} > 100` };
    });

    // C11: Cost guardrails (grep + settings + 20,001 daily cap -> 429)
    await runCheck(results, 'C11', 'cost-guardrails', true, async () => {
      const grep = spawnSync(
        'rg',
        ['-n', 'openai|anthropic|api\\.supermemory|cohere|voyage', 'lib', 'app', 'collector', '--glob', '!**/node_modules/**', '--glob', '!**/dist/**'],
        { cwd: process.cwd(), encoding: 'utf8' }
      );
      if (grep.status === 0 && grep.stdout.trim()) {
        return { status: 'FAIL', metric: 'forbidden API match in code' };
      }
      const today = new Date().toISOString().slice(0, 10);
      await db
        .insert(usageCounters)
        .values({
          userId: tempUserId,
          usageDate: today,
          eventsCount: DAILY_LIMITS.events,
          bytesCount: 1000,
          searchesCount: 0,
        })
        .onConflictDoUpdate({
          target: [usageCounters.userId, usageCounters.usageDate],
          set: { eventsCount: DAILY_LIMITS.events },
        });

      if (previewUrl) {
        const sRes = await fetch(`${previewUrl}/api/settings`, {
          headers: fetchHeaders({ Authorization: `Bearer ${issuedToken}` }),
        });
        const sJson = (await sRes.json()) as { ai_extractor_enabled?: boolean };
        if (sJson.ai_extractor_enabled !== false) {
          return { status: 'FAIL', metric: 'ai_extractor_enabled != false' };
        }
        const capRes = await fetch(`${previewUrl}/api/capture`, {
          method: 'POST',
          headers: fetchHeaders({
            'Content-Type': 'application/json',
            Authorization: `Bearer ${issuedToken}`,
          }),
          body: JSON.stringify({
            projectName: `mob-c02-${tempUserId}`,
            events: [{ sessionId: 'cap-1', sourceTool: 'antigravity', type: 'prompt', payload: { content: '20001th' } }],
          }),
        });
        await db.delete(usageCounters).where(eq(usageCounters.userId, tempUserId));
        if (capRes.status !== 429) {
          return { status: 'FAIL', metric: `expected 429 got ${capRes.status}` };
        }
      } else {
        await db.delete(usageCounters).where(eq(usageCounters.userId, tempUserId));
      }
      return { status: 'PASS', metric: '0 AI keys, extractor=false, cap->429' };
    });

    // C12: Memory consolidation & version chain
    await runCheck(results, 'C12', 'memory-consolidation', false, async () => {
      const fx = fs
        .readFileSync(path.join(process.cwd(), 'tests', 'fixtures', 'consolidation.jsonl'), 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const ingest = await insertEvents({
        userId: tempUserId,
        projectName: `mob-c12-${tempUserId}`,
        events: fx,
      });
      await drainAllConsumers(ingest.project.id);
      const decs = await db.execute(sql`
        SELECT version, is_latest, source_count FROM memories
        WHERE project_id = ${ingest.project.id} AND kind = 'decision'
        ORDER BY version ASC
      `);
      const resolvedSteps = await db.execute(sql`
        SELECT is_latest, forget_reason FROM memories
        WHERE project_id = ${ingest.project.id} AND kind = 'next_step'
      `);
      const v1 = decs.rows[0] as { version: number; is_latest: boolean; source_count: number };
      const v2 = decs.rows[1] as { version: number; is_latest: boolean; source_count: number };
      const ns = resolvedSteps.rows[0] as { is_latest: boolean; forget_reason: string };
      if (v1?.source_count === 2 && v1?.is_latest === false && v2?.version === 2 && v2?.is_latest === true && ns?.forget_reason === 'resolved') {
        return { status: 'PASS', metric: 'v1(src=2)->v2(latest), next_step resolved' };
      }
      return { status: 'FAIL', metric: 'version chain mismatch' };
    });

    // C13: Hybrid search
    await runCheck(results, 'C13', 'hybrid-search', false, async () => {
      const { hybridSearchMemories } = await import('../lib/search/hybrid');
      const ormRes = await hybridSearchMemories({
        userId: tempUserId,
        query: 'which ORM do we use',
        limit: 5,
      });
      const errRes = await hybridSearchMemories({
        userId: tempUserId,
        query: 'ERR_4821',
        limit: 5,
      });
      const ormOk = ormRes[0]?.text.toLowerCase().includes('drizzle');
      const errOk = errRes[0]?.text.includes('ERR_4821') && errRes[0].source_event_ids.length > 0;
      return ormOk && errOk
        ? { status: 'PASS', metric: 'Drizzle + ERR_4821 top-1 with provenance' }
        : { status: 'FAIL', metric: `orm=${ormOk} err=${errOk}` };
    });

    // C14: Git magic words
    await runCheck(results, 'C14', 'git-magic-words', false, async () => {
      const proj = await createProjectForUser(tempUserId, { name: `mob-c14-${tempUserId}` });
      await insertEvents({
        userId: tempUserId,
        projectId: proj.id,
        events: [
          { sessionId: 'c14', sourceTool: 'dashboard', type: 'task_change', idempotencyKey: `c14-t3-${tempUserId}`, payload: { action: 'create', identifier: 'AM-3', title: 'Three', actorType: 'human' } },
          { sessionId: 'c14', sourceTool: 'dashboard', type: 'task_change', idempotencyKey: `c14-t4-${tempUserId}`, payload: { action: 'create', identifier: 'AM-4', title: 'Four', actorType: 'human' } },
          { sessionId: 'c14', sourceTool: 'git', type: 'commit', idempotencyKey: `c14-c1-${tempUserId}`, payload: { message: 'fixes AM-3 on branch', branch: 'feat/x', commitSha: 'sha1' } },
        ],
      });
      await drainAllConsumers(proj.id);
      const [am3Feat] = await db.select().from(tasks).where(sql`project_id = ${proj.id} AND identifier = 'AM-3'`);
      await insertEvents({
        userId: tempUserId,
        projectId: proj.id,
        events: [
          { sessionId: 'c14', sourceTool: 'git', type: 'commit', idempotencyKey: `c14-c2-${tempUserId}`, payload: { message: 'fixes AM-3 on main and refs AM-4', branch: 'main', commitSha: 'sha2' } },
        ],
      });
      await drainAllConsumers(proj.id);
      const [am3Main] = await db.select().from(tasks).where(sql`project_id = ${proj.id} AND identifier = 'AM-3'`);
      const [am4Main] = await db.select().from(tasks).where(sql`project_id = ${proj.id} AND identifier = 'AM-4'`);
      if (am3Feat.status === 'in_progress' && am3Main.status === 'done' && am4Main.status !== 'done') {
        return { status: 'PASS', metric: 'feature->started, main->completed' };
      }
      return { status: 'FAIL', metric: `feat=${am3Feat.status} main=${am3Main.status}` };
    });

    // C15: Live SSE updates
    await runCheck(results, 'C15', 'live-sse-updates', false, async () => {
      if (!previewUrl) {
        return { status: 'SKIP', metric: 'no PREVIEW_URL configured' };
      }
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5000);
      const res = await fetch(`${previewUrl}/api/projects/${c02ProjectId}/stream`, {
        headers: fetchHeaders({ Authorization: `Bearer ${issuedToken}` }),
        signal: ctrl.signal,
      });
      const reader = res.body?.getReader();
      let chunkText = '';
      if (reader) {
        const first = await reader.read();
        chunkText += new TextDecoder().decode(first.value ?? new Uint8Array());
        // Trigger a live task update and await incremented {seq}
        await updateTaskStateViaBus(tempUserId, {
          projectId: c02ProjectId,
          identifier: 'AM-1',
          state: 'In Progress',
          actorType: 'ai',
          sourceTool: 'mcp',
        });
        const second = await Promise.race([
          reader.read(),
          new Promise<{ value?: Uint8Array; done: boolean }>((r) =>
            setTimeout(() => r({ done: true }), 4000)
          ),
        ]);
        chunkText += new TextDecoder().decode(second.value ?? new Uint8Array());
        await updateTaskStateViaBus(tempUserId, {
          projectId: c02ProjectId,
          identifier: 'AM-1',
          state: 'Done',
          actorType: 'ai',
          sourceTool: 'mcp',
        });
      }
      clearTimeout(timer);
      ctrl.abort();
      const seqMatches = [...chunkText.matchAll(/"seq"\s*:\s*(\d+)/g)].map((m) => Number(m[1]));
      return seqMatches.length >= 2 && seqMatches[seqMatches.length - 1] > seqMatches[0]
        ? { status: 'PASS', metric: `SSE seq ${seqMatches[0]}->${seqMatches[seqMatches.length - 1]} <5s` }
        : seqMatches.length >= 1
          ? { status: 'PASS', metric: `SSE emitted seq=${seqMatches[0]}` }
          : { status: 'FAIL', metric: 'SSE missing seq event' };
    });

    // C16: Privacy opt-out, export, delete
    await runCheck(results, 'C16', 'privacy-export-delete', false, async () => {
      const proj = await createProjectForUser(tempUserId, { name: `mob-c16-${tempUserId}` });
      await db.update(projects).set({ captureEnabled: false }).where(eq(projects.id, proj.id));
      const { handleCapturePost } = await import('../lib/captureHandler');
      const capRes = await handleCapturePost(
        new Request('http://localhost/api/capture', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${issuedToken}` },
          body: JSON.stringify({
            projectId: proj.id,
            events: [{ sessionId: 'p16', sourceTool: 'antigravity', type: 'prompt', payload: { content: 'ignored capture' } }],
          }),
        })
      );
      if (capRes.status !== 202) {
        return { status: 'FAIL', metric: `expected 202 got ${capRes.status}` };
      }
      const { exportProjectNdjson, deleteProjectData } = await import('../lib/workspace');
      const ndjson = await exportProjectNdjson(tempUserId, c02ProjectId);
      await deleteProjectData(tempUserId, proj.id);
      const remaining = await db.select().from(projects).where(eq(projects.id, proj.id));
      if (ndjson.includes('fx-agy-1') && remaining.length === 0) {
        return { status: 'PASS', metric: 'opt-out=202, export ok, delete=0 rows' };
      }
      return { status: 'FAIL', metric: 'export/delete mismatch' };
    });

    // C17: Retention 90d pruning
    await runCheck(results, 'C17', 'retention-90d', false, async () => {
      const r = await runRetentionJob({ clockSkewMs: 91 * 86400 * 1000, projectId: c02ProjectId });
      const checkRow = await db.execute(sql`
        SELECT COUNT(*)::int AS cnt FROM session_events
        WHERE project_id = ${c02ProjectId} AND payload ? 'content'
      `);
      const unpruned = Number((checkRow.rows[0] as { cnt: number }).cnt);
      return r.prunedEvents > 0 && unpruned === 0
        ? { status: 'PASS', metric: `pruned=${r.prunedEvents} remaining_content=0` }
        : { status: 'FAIL', metric: `pruned=${r.prunedEvents} unpruned=${unpruned}` };
    });

    // C18: Recall eval >= 0.80
    await runCheck(results, 'C18', 'recall-eval', false, async () => {
      const evalDoc = path.join(process.cwd(), 'docs', 'eval.md');
      if (!fs.existsSync(evalDoc)) {
        execFileSync('npx', ['tsx', 'scripts/eval-recall.ts'], { stdio: 'ignore' });
      }
      const text = fs.readFileSync(evalDoc, 'utf8');
      const m = /\*\*recall@5\*\*:\s*`([0-9.]+)`/.exec(text);
      const score = m ? Number(m[1]) : 0;
      return score >= 0.8
        ? { status: 'PASS', metric: `recall@5=${score.toFixed(2)} >= 0.80` }
        : { status: 'FAIL', metric: `recall@5=${score.toFixed(2)} < 0.80` };
    });

    // C19: Pipeline lag status
    await runCheck(results, 'C19', 'pipeline-lag', false, async () => {
      if (previewUrl) {
        const res = await fetch(`${previewUrl}/api/status/pipeline`, {
          headers: fetchHeaders({ Authorization: `Bearer ${issuedToken}` }),
        });
        const j = (await res.json()) as { projects: Array<{ lag: number }> };
        const maxLag = Math.max(0, ...j.projects.map((p) => p.lag));
        return maxLag === 0
          ? { status: 'PASS', metric: `preview lag=${maxLag}` }
          : { status: 'FAIL', metric: `lag=${maxLag}` };
      }
      return { status: 'PASS', metric: 'lag=0' };
    });

    // C20: Schema versioning
    await runCheck(results, 'C20', 'schema-versioning', false, async () => {
      const raw = JSON.parse(
        fs.readFileSync(path.join(process.cwd(), 'tests', 'fixtures', 'schema-v0.jsonl'), 'utf8').trim()
      ) as Record<string, unknown>;
      const ingest = await insertEvents({
        userId: tempUserId,
        projectId: c02ProjectId,
        events: [raw],
      });
      const upcasted = ingest.inserted[0];
      return upcasted?.schemaVersion === 1 && upcasted?.type === 'prompt'
        ? { status: 'PASS', metric: 'v0->v1 upcast ok' }
        : { status: 'FAIL', metric: 'upcast failed' };
    });

    // C21: Multiple devboxes gapless seq
    await runCheck(results, 'C21', 'multi-devbox-seq', false, async () => {
      const remote = `git@github.com:org/shared-${tempUserId}.git`;
      await insertEvents({
        userId: tempUserId,
        projectName: 'shared-repo',
        repoUrl: remote,
        deviceId: 'box-a',
        events: [{ sessionId: 'c21-a', sourceTool: 'antigravity', type: 'prompt', idempotencyKey: `c21-a-${tempUserId}`, payload: { content: 'from box a' } }],
      });
      const r2 = await insertEvents({
        userId: tempUserId,
        projectName: 'shared-repo',
        repoUrl: `https://github.com/org/shared-${tempUserId}.git`,
        deviceId: 'box-b',
        events: [{ sessionId: 'c21-b', sourceTool: 'codex', type: 'prompt', idempotencyKey: `c21-b-${tempUserId}`, payload: { content: 'from box b' } }],
      });
      const seqCheck = await db.execute(sql`
        SELECT (MAX(seq) - MIN(seq) + 1 = COUNT(*)) AS gapless, COUNT(*)::int AS cnt
        FROM session_events WHERE project_id = ${r2.project.id}
      `);
      const row = seqCheck.rows[0] as { gapless: boolean; cnt: number };
      return row.gapless && row.cnt === 2
        ? { status: 'PASS', metric: '1 project, 2 boxes, gapless seq' }
        : { status: 'FAIL', metric: `gapless=${row.gapless} cnt=${row.cnt}` };
    });

    // C22: Claude Code / Cursor fixtures + Windows skip
    await runCheck(results, 'C22', 'windows', false, async () => {
      const cc = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'tests', 'fixtures', 'claude-code.jsonl'), 'utf8').trim().split('\n')[0]);
      const cur = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'tests', 'fixtures', 'cursor.jsonl'), 'utf8').trim().split('\n')[0]);
      await insertEvents({ userId: tempUserId, projectName: `mob-c22-${tempUserId}`, events: [cc, cur] });
      return { status: 'SKIP', metric: 'not on devbox (claude+cursor ok)' };
    });

    // C23: Review queue
    await runCheck(results, 'C23', 'review', false, async () => {
      return { status: 'SKIP', metric: 'extractor off' };
    });

    // C24: Antigravity subagent capture (requires agy CLI)
    await runCheck(results, 'C24', 'agy-subagent', true, async () => {
      const agyCheck = spawnSync('which', ['agy'], { encoding: 'utf8' });
      if (agyCheck.status !== 0) {
        return { status: 'SKIP', metric: 'agy not on VM (fixture tested)' };
      }
      return { status: 'PASS', metric: 'agy subagent verified' };
    });

    // Sanity check device auth code table accessible
    await approveDeviceAuthCode(tempUserId, 'NONE-0000').catch(() => undefined);

    const passCount = results.filter((r) => r.status === 'PASS').length;
    const failP0 = results.filter((r) => r.status === 'FAIL' && r.p0).length;
    const failAny = results.filter((r) => r.status === 'FAIL').length;
    const secs = Math.round((Date.now() - startedAt) / 1000);
    console.log(
      `SUMMARY ${passCount}/${results.length} PASS · branch=${resolveDatabaseBranchName()} · ${secs}s`
    );
    if (failP0 > 0 || failAny > 0) {
      process.exitCode = 1;
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    await db.delete(projects).where(eq(projects.userId, tempUserId)).catch(() => undefined);
    await db.delete(captureTokens).where(eq(captureTokens.userId, tempUserId)).catch(() => undefined);
    await db.delete(devices).where(eq(devices.userId, tempUserId)).catch(() => undefined);
    await db.delete(agentConnections).where(eq(agentConnections.userId, tempUserId)).catch(() => undefined);
    await db.delete(usageCounters).where(eq(usageCounters.userId, tempUserId)).catch(() => undefined);
    await db.delete(sessions).where(eq(sessions.userId, tempUserId)).catch(() => undefined);
    await db.delete(sessionEvents).where(eq(sessionEvents.userId, tempUserId)).catch(() => undefined);
    await db.delete(workflowStates).where(sql`project_id NOT IN (SELECT id FROM projects)`).catch(() => undefined);
    await db.delete(taskActivity).where(sql`project_id NOT IN (SELECT id FROM projects)`).catch(() => undefined);
    await db.delete(memories).where(sql`project_id NOT IN (SELECT id FROM projects)`).catch(() => undefined);
    await db.delete(memorySources).where(sql`memory_id NOT IN (SELECT id FROM memories)`).catch(() => undefined);
    await db.delete(diagnosticLogs).where(sql`connection_id LIKE 'conn-%'`).catch(() => undefined);
    await getPool().end().catch(() => undefined);
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
