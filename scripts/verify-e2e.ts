import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { and, eq } from 'drizzle-orm';
import { db, getPool } from '../db';
import { agentConnections, captures, diagnosticLogs, memoryEntries, projects } from '../db/schema';
import {
  authorizeAgentConnection,
  getWorkspaceSnapshot,
  revokeAgentConnection,
} from '../lib/workspace';

function runPythonStdin(scriptPath: string, payloadObj: unknown, timeoutMs = 60_000): Promise<string> {
  const pythonBin = fs.existsSync('/opt/pyenv/shims/python') ? '/opt/pyenv/shims/python' : 'python3';
  return new Promise((resolve, reject) => {
    const child = spawn(pythonBin, [scriptPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`Python helper timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', (d) => (stdout += String(d)));
    child.stderr.on('data', (d) => (stderr += String(d)));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(`Python helper exited ${code}: ${stderr.slice(0, 600)}`));
    });
    child.stdin.write(JSON.stringify(payloadObj));
    child.stdin.end();
  });
}

function previewHeaders(extra?: Record<string, string>): Record<string, string> {
  const bypass = process.env.VERCEL_PROTECTION_BYPASS_SECRET;
  return {
    ...(bypass ? { 'x-vercel-protection-bypass': bypass } : {}),
    ...extra,
  };
}

function base64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function clerkApi(
  secretKey: string,
  apiPath: string,
  method: string = 'GET',
  body?: unknown
) {
  const res = await fetch(`https://api.clerk.com/v1${apiPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${secretKey}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    throw new Error(`Clerk API ${method} ${apiPath} (${res.status}): ${text}`);
  }
  return json;
}

function runCli(
  cliPath: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; input?: string }
): string {
  return execFileSync(process.execPath, [cliPath, ...args], {
    cwd: opts.cwd,
    env: opts.env,
    input: opts.input,
    encoding: 'utf8',
    timeout: 20_000,
  });
}

function makeTempGitRepo(baseDir: string, name: string, remoteUrl: string, commitMsg: string): string {
  const repoDir = path.join(baseDir, name);
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'e2e@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'E2E Runner'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['remote', 'add', 'origin', remoteUrl], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'README.md'), `# ${name}\n`);
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', commitMsg], { cwd: repoDir, stdio: 'ignore' });
  return repoDir;
}

async function getRealClerkOAuthToken(
  clerkSecretKey: string,
  clerkUserId: string,
  mcpUrl: string
): Promise<{ accessToken: string; clientId: string; oauthAppId: string }> {
  const prmUrl = mcpUrl.replace(/\/mcp$/, '/.well-known/oauth-protected-resource/mcp');
  const prmRes = await fetch(prmUrl, { headers: previewHeaders() });
  if (!prmRes.ok) throw new Error(`PRM fetch failed (${prmRes.status}) at ${prmUrl}`);
  const prm = (await prmRes.json()) as { resource: string; authorization_servers: string[] };
  if (prm.resource !== mcpUrl) {
    throw new Error(`PRM resource mismatch: expected ${mcpUrl}, got ${prm.resource}`);
  }

  const issuer = prm.authorization_servers[0];
  const asmRes = await fetch(`${issuer}/.well-known/oauth-authorization-server`);
  if (!asmRes.ok) throw new Error(`AS metadata fetch failed (${asmRes.status})`);
  const asm = (await asmRes.json()) as { authorization_endpoint: string; token_endpoint: string };

  let capturedCallbackUrl: string | null = null;
  const callbackServer = http.createServer((req, res) => {
    const port = (callbackServer.address() as { port: number }).port;
    capturedCallbackUrl = `http://127.0.0.1:${port}${req.url}`;
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('OK');
  });
  await new Promise<void>((r) => callbackServer.listen(0, '127.0.0.1', r));
  const callbackPort = (callbackServer.address() as { port: number }).port;
  const callbackUrl = `http://127.0.0.1:${callbackPort}/callback`;

  let oauthAppId = '';
  const tmpPy = path.join(os.tmpdir(), `clerk-consent-${randomUUID().slice(0, 8)}.py`);

  try {
    const signInToken = (await clerkApi(clerkSecretKey, '/sign_in_tokens', 'POST', {
      user_id: clerkUserId,
      expires_in_seconds: 300,
    })) as { url: string };

    const appRes = (await clerkApi(clerkSecretKey, '/oauth_applications', 'POST', {
      name: `e2e-preview-${randomUUID().slice(0, 8)}`,
      public: true,
      scopes: 'profile openid email',
      redirect_uris: [callbackUrl],
    })) as { id: string; client_id: string };
    oauthAppId = appRes.id;

    const codeVerifier = base64url(randomBytes(32));
    const codeChallenge = base64url(createHash('sha256').update(codeVerifier).digest());
    const state = randomUUID();

    const authorizeUrl = new URL(asm.authorization_endpoint);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('client_id', appRes.client_id);
    authorizeUrl.searchParams.set('redirect_uri', callbackUrl);
    authorizeUrl.searchParams.set('scope', 'profile');
    authorizeUrl.searchParams.set('state', state);
    authorizeUrl.searchParams.set('code_challenge', codeChallenge);
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');
    authorizeUrl.searchParams.set('resource', mcpUrl);

    fs.writeFileSync(
      tmpPy,
      `import sys, json
from playwright.sync_api import sync_playwright
payload = json.load(sys.stdin)
with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    ctx = b.new_context()
    page = ctx.new_page()
    page.goto(payload["ticket_url"], wait_until="domcontentloaded", timeout=30000)
    for _ in range(24):
        if any(c["name"].startswith("__session") or c["name"] == "__client" for c in ctx.cookies()):
            page.wait_for_timeout(1200)
            break
        page.wait_for_timeout(500)
    page.goto(payload["auth_url"], wait_until="domcontentloaded", timeout=30000)
    for _ in range(40):
        if page.url.startswith(payload["callback_prefix"]):
            break
        for label in ["Allow", "Authorize", "Continue", "Accept"]:
            btn = page.get_by_role("button", name=label)
            if btn.count() > 0 and btn.first.is_visible() and btn.first.is_enabled():
                btn.first.click()
                break
        page.wait_for_timeout(500)
    print(json.dumps({"final_url": page.url}))
    b.close()
`
    );

    const stdout = await runPythonStdin(tmpPy, {
      ticket_url: signInToken.url,
      auth_url: authorizeUrl.toString(),
      callback_prefix: callbackUrl,
    });
    const out = JSON.parse(stdout.trim()) as { final_url?: string };
    const finalUrl = capturedCallbackUrl || (out.final_url?.startsWith(callbackUrl) ? out.final_url : null);
    if (!finalUrl) throw new Error(`Clerk OAuth browser flow did not reach callback`);

    const cb = new URL(finalUrl);
    const code = cb.searchParams.get('code');
    if (!code || cb.searchParams.get('state') !== state) {
      throw new Error(`Invalid OAuth callback params: ${cb.search}`);
    }

    const tokenRes = await fetch(asm.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: callbackUrl,
        client_id: appRes.client_id,
        code_verifier: codeVerifier,
        resource: mcpUrl,
      }).toString(),
    });
    const tokenJson = (await tokenRes.json()) as { access_token?: string };
    if (!tokenRes.ok || !tokenJson.access_token) {
      throw new Error(`OAuth token exchange failed (${tokenRes.status}): ${JSON.stringify(tokenJson)}`);
    }

    return { accessToken: tokenJson.access_token, clientId: appRes.client_id, oauthAppId };
  } finally {
    callbackServer.close();
    fs.rmSync(tmpPy, { force: true });
  }
}

async function verifyDashboardInBrowser(
  clerkSecretKey: string,
  clerkUserId: string,
  previewUrl: string,
  mode: 'empty' | 'populated',
  expectedNewestFirst?: [string, string]
) {
  const signInToken = (await clerkApi(clerkSecretKey, '/sign_in_tokens', 'POST', {
    user_id: clerkUserId,
    expires_in_seconds: 300,
  })) as { url: string; token: string };

  const bypassSecret = process.env.VERCEL_PROTECTION_BYPASS_SECRET ?? '';
  const tmpPy = path.join(os.tmpdir(), `dash-check-${randomUUID().slice(0, 8)}.py`);
  fs.writeFileSync(
    tmpPy,
    `import sys, json
from playwright.sync_api import sync_playwright
payload = json.load(sys.stdin)
with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    ctx = b.new_context()
    page = ctx.new_page()
    if payload.get("bypass"):
        ctx.request.get(
            payload["preview_url"] + "/api/health",
            headers={
                "x-vercel-protection-bypass": payload["bypass"],
                "x-vercel-set-bypass-cookie": "samesitenone",
            },
            timeout=30000,
        )
    page.goto(payload["preview_url"] + "/", wait_until="domcontentloaded", timeout=30000)
    page.wait_for_function("() => Boolean(window.Clerk && window.Clerk.loaded)", timeout=25000)
    page.evaluate(
        """async (ticket) => {
            const res = await window.Clerk.client.signIn.create({ strategy: 'ticket', ticket });
            await window.Clerk.setActive({ session: res.createdSessionId });
        }""",
        payload["ticket"],
    )
    page.reload(wait_until="domcontentloaded", timeout=30000)
    target_text = "Set up automatic capture on your laptop" if payload["mode"] == "empty" else "View "
    try:
        page.get_by_text(target_text).first.wait_for(timeout=25000)
    except Exception:
        print(json.dumps({
            "error": "timeout",
            "url": page.url,
            "title": page.title(),
            "body_preview": page.locator("body").inner_text()[:400],
        }))
        b.close()
        sys.exit(0)
    body_overview = page.locator("body").inner_text()
    headings = [h.inner_text().strip() for h in page.locator("main h2").all()]
    timeline_text = ""
    if payload["mode"] == "populated":
        page.locator("main h2", has_text="repo-alpha").first.click()
        page.get_by_text("Captures timeline").first.wait_for(timeout=10000)
        timeline_text = page.locator("body").inner_text()
    print(json.dumps({
        "url": page.url,
        "headings": headings,
        "body_overview": body_overview,
        "timeline_text": timeline_text,
    }))
    b.close()
`
  );

  try {
    const stdout = await runPythonStdin(
      tmpPy,
      {
        ticket: signInToken.token,
        preview_url: previewUrl,
        mode,
        bypass: bypassSecret,
      },
      90_000
    );
    const out = JSON.parse(stdout.trim()) as {
      error?: string;
      url: string;
      title?: string;
      body_preview?: string;
      headings?: string[];
      body_overview?: string;
      timeline_text?: string;
    };
    if (out.error) {
      throw new Error(
        `Dashboard UI check timed out at ${out.url} (title="${out.title}"): ${out.body_preview}`
      );
    }

    if (mode === 'empty') {
      if (!out.body_overview?.includes('Set up automatic capture on your laptop')) {
        throw new Error('Browser empty state did not show collector setup instructions');
      }
      if (out.body_overview.includes('Agent Memory Core')) {
        throw new Error('Browser empty state unexpectedly showed hard-coded sample project!');
      }
      return {
        url: out.url,
        headings: out.headings ?? [],
        body_overview: out.body_overview ?? '',
        timeline_text: out.timeline_text ?? '',
      };
    }

    const headings = out.headings ?? [];
    if (expectedNewestFirst) {
      const [firstExpected, secondExpected] = expectedNewestFirst;
      const idx1 = headings.findIndex((h) => h.includes(firstExpected));
      const idx2 = headings.findIndex((h) => h.includes(secondExpected));
      if (idx1 === -1 || idx2 === -1 || idx1 > idx2) {
        throw new Error(
          `Expected project cards ordered newest first (${firstExpected} before ${secondExpected}), got headings=${JSON.stringify(headings)}`
        );
      }
    }
    const timelineText = out.timeline_text ?? '';
    const bodyOverview = out.body_overview ?? '';
    if (!timelineText.includes('Where you stopped') || !timelineText.includes('src/auth.ts')) {
      throw new Error('Clicking project card did not open captures timeline with Where you stopped and src/auth.ts');
    }
    if (
      bodyOverview.includes('sk-') ||
      bodyOverview.includes('ghp_') ||
      timelineText.includes('sk-') ||
      timelineText.includes('ghp_')
    ) {
      throw new Error('Secret literal sk- or ghp_ rendered on browser dashboard UI!');
    }
    return {
      url: out.url,
      headings,
      body_overview: bodyOverview,
      timeline_text: timelineText,
    };
  } finally {
    fs.rmSync(tmpPy, { force: true });
  }
}

async function main() {
  const previewUrl = (process.env.PREVIEW_URL ?? process.env.NEXT_APP_URL ?? '').replace(/\/+$/, '');
  if (!previewUrl) {
    throw new Error('PREVIEW_URL env var is required (must be Vercel PREVIEW URL, not production).');
  }
  if (previewUrl.includes('agent-memory-jade.vercel.app')) {
    throw new Error('REFUSING to run verify-e2e against production URL!');
  }

  const dbHost = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL).hostname : '';
  if (dbHost.includes('sweet-hall')) {
    throw new Error('REFUSING to run verify-e2e against production Neon branch!');
  }

  const cliPath = path.resolve(import.meta.dirname, '../collector/dist/cli.js');
  if (!fs.existsSync(cliPath)) {
    throw new Error(`Missing built collector CLI at ${cliPath}. Run npm run build inside collector/ first.`);
  }

  const clerkSecretKey = process.env.CLERK_SECRET_KEY ?? '';
  if (!clerkSecretKey) {
    throw new Error('CLERK_SECRET_KEY missing');
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'am-e2e-'));
  const collectorHome = path.join(tmpRoot, 'collector-home');
  const claudeSettingsPath = path.join(tmpRoot, 'claude-settings.json');
  const codexSessionsDir = path.join(tmpRoot, 'codex-sessions');
  const cliEnv: NodeJS.ProcessEnv = {
    ...process.env,
    AGENT_MEMORY_COLLECTOR_HOME: collectorHome,
    CLAUDE_SETTINGS_PATH: claudeSettingsPath,
    CODEX_SESSIONS_DIR: codexSessionsDir,
  };

  let clerkUserId: string | undefined;
  let oauthAppId: string | undefined;
  const createdConnectionIds: string[] = [];

  try {
    console.log(`=== E2E Verification Against Preview: ${previewUrl} ===`);

    // Check health + Neon branch
    const healthRes = await fetch(`${previewUrl}/api/health`, { headers: previewHeaders() });
    if (!healthRes.ok) throw new Error(`/api/health returned ${healthRes.status}`);
    const health = (await healthRes.json()) as {
      ok: boolean;
      services?: { postgres?: { status?: string; branch?: string } };
    };
    console.log('1. /api/health:', JSON.stringify(health));
    if (!health.ok || health.services?.postgres?.branch !== 'auto-capture-test') {
      throw new Error(`Preview health must use auto-capture-test branch; got ${JSON.stringify(health)}`);
    }

    // Check 4a: Unauthenticated /api/capture returns 401
    const unauthCap = await fetch(`${previewUrl}/api/capture`, {
      method: 'POST',
      headers: previewHeaders(),
    });
    console.log('2. Unauthenticated POST /api/capture status:', unauthCap.status);
    if (unauthCap.status !== 401) {
      throw new Error(`Expected 401 from unauthenticated POST /api/capture, got ${unauthCap.status}`);
    }

    // Create temporary Clerk user + local collector token + rate-limit test connection
    const suffix = randomUUID().slice(0, 8);
    const createdUser = (await clerkApi(clerkSecretKey, '/users', 'POST', {
      email_address: [`e2e-autocapture-${suffix}@example.com`],
      first_name: 'Auto',
      last_name: 'Capture',
      skip_password_requirement: true,
    })) as { id: string };
    clerkUserId = createdUser.id;
    console.log('3. Created temporary Clerk user:', clerkUserId);

    // Check 7a: Empty state for new user (no sample project) in DB and real browser
    const initialSnap = await getWorkspaceSnapshot(clerkUserId);
    if (initialSnap.projects.length !== 0) {
      throw new Error(`Expected 0 projects for new user, got ${initialSnap.projects.length}`);
    }
    await verifyDashboardInBrowser(clerkSecretKey, clerkUserId, previewUrl, 'empty');
    console.log('4. New user empty state verified (DB + live Preview browser): projects = 0, no Agent Memory Core');

    const { connection: collectorConn, internalSessionToken: collectorToken } =
      await authorizeAgentConnection(clerkUserId, 'e2e-collector');
    createdConnectionIds.push(collectorConn.connectionId);

    const { connection: rateConn, internalSessionToken: rateToken } =
      await authorizeAgentConnection(clerkUserId, 'e2e-rate-limiter');
    createdConnectionIds.push(rateConn.connectionId);

    // Check 2a: test-redact
    const redactOut = runCli(
      cliPath,
      ['test-redact', 'my key is sk-test123abc456def and token ghp_abcdefghijklmnop1234'],
      { cwd: tmpRoot, env: cliEnv }
    ).trim();
    console.log('5. test-redact output:', redactOut);
    if (redactOut !== 'my key is [REDACTED] and token [REDACTED]') {
      throw new Error(`Unexpected test-redact output: ${redactOut}`);
    }

    // Check 1a & 1b: collector init + status
    const initEnv: NodeJS.ProcessEnv = {
      ...cliEnv,
      AGENT_MEMORY_COLLECTOR_TOKEN: collectorToken,
      AGENT_MEMORY_CONNECTION_ID: collectorConn.connectionId,
    };
    const initOut = runCli(
      cliPath,
      ['init', '--server-url', previewUrl, '--claude-settings', claudeSettingsPath],
      { cwd: tmpRoot, env: initEnv }
    );
    console.log('6. init output:\n' + initOut.trim());
    if (!initOut.includes('Hooks installed: 6')) {
      throw new Error('Expected Hooks installed: 6');
    }

    const status1 = runCli(cliPath, ['status'], { cwd: tmpRoot, env: cliEnv });
    console.log('7. initial status:\n' + status1.trim());

    // Prepare 2 git repos
    const repoOne = makeTempGitRepo(
      tmpRoot,
      'repo-alpha',
      `https://github.com/e2e/repo-alpha-${suffix}.git`,
      'Add webhook parser commit'
    );
    const repoTwo = makeTempGitRepo(
      tmpRoot,
      'repo-beta',
      `https://github.com/e2e/repo-beta-${suffix}.git`,
      'Initialize billing worker'
    );

    // Check 1c, 2c, 5a-c: Run simulated Claude Code hooks in repo-alpha
    const sessionOne = `claude-e2e-${suffix}`;
    runCli(cliPath, ['hook', 'UserPromptSubmit'], {
      cwd: repoOne,
      env: cliEnv,
      input: JSON.stringify({
        session_id: sessionOne,
        cwd: repoOne,
        prompt: 'Fix auth token sk-test123abc456def and webhook ghp_abcdefghijklmnop1234 in src/auth.ts',
      }),
    });

    // Noise tool (Read) - must be dropped
    runCli(cliPath, ['hook', 'PostToolUse'], {
      cwd: repoOne,
      env: cliEnv,
      input: JSON.stringify({
        session_id: sessionOne,
        cwd: repoOne,
        tool_name: 'Read',
        tool_input: { file_path: 'src/auth.ts' },
      }),
    });

    // 20 edits to same file -> must collapse to 1 capture row in DB
    for (let i = 1; i <= 20; i++) {
      runCli(cliPath, ['hook', 'PostToolUse'], {
        cwd: repoOne,
        env: cliEnv,
        input: JSON.stringify({
          session_id: sessionOne,
          cwd: repoOne,
          tool_name: 'Edit',
          tool_input: { file_path: path.join(repoOne, 'src/auth.ts') },
        }),
      });
    }

    // Failing test command
    runCli(cliPath, ['hook', 'PostToolUse'], {
      cwd: repoOne,
      env: cliEnv,
      input: JSON.stringify({
        session_id: sessionOne,
        cwd: repoOne,
        tool_name: 'Bash',
        tool_use_id: `bash-fail-${suffix}`,
        tool_input: { command: 'npm test -- auth.test.ts' },
        tool_response: { exitCode: 1, stderr: 'AssertionError: token mismatch' },
      }),
    });

    // SessionEnd triggers immediate summary
    runCli(cliPath, ['hook', 'SessionEnd'], {
      cwd: repoOne,
      env: cliEnv,
      input: JSON.stringify({
        session_id: sessionOne,
        cwd: repoOne,
        reason: 'exit',
        last_assistant_message: 'Updated src/auth.ts but tests still fail.\nTODO: align issuer trailing slash',
      }),
    });

    const statusAfterHook = runCli(cliPath, ['status'], { cwd: tmpRoot, env: cliEnv });
    console.log('8. status after Claude hooks:\n' + statusAfterHook.trim());

    // Check 1e: Offline queue test + Check 4c: second project via Codex session
    const closedSrv = http.createServer();
    await new Promise<void>((r) => closedSrv.listen(0, '127.0.0.1', r));
    const deadPort = (closedSrv.address() as { port: number }).port;
    await new Promise<void>((r) => closedSrv.close(() => r()));

    const cfgPath = path.join(collectorHome, 'config.json');
    const savedCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(cfgPath, JSON.stringify({ ...savedCfg, serverUrl: `http://127.0.0.1:${deadPort}` }));

    runCli(cliPath, ['hook', 'UserPromptSubmit'], {
      cwd: repoTwo,
      env: cliEnv,
      input: JSON.stringify({
        session_id: `offline-sess-${suffix}`,
        cwd: repoTwo,
        prompt: 'Work queued offline for aurora-keyword endpoint',
      }),
    });
    const statusQueued = runCli(cliPath, ['status'], { cwd: tmpRoot, env: cliEnv });
    console.log('9. status while offline:\n' + statusQueued.trim());
    if (!statusQueued.includes('Events queued: 1')) {
      throw new Error(`Expected Events queued: 1 while offline, got:\n${statusQueued}`);
    }

    // Restore serverUrl and write a Codex session in repoTwo
    fs.writeFileSync(cfgPath, JSON.stringify(savedCfg));
    const codexDateDir = path.join(codexSessionsDir, '2026', '12', '05');
    fs.mkdirSync(codexDateDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexDateDir, `rollout-2026-12-05T18-00-00-${suffix}.jsonl`),
      [
        JSON.stringify({ type: 'session_meta', payload: { id: `codex-${suffix}`, cwd: repoTwo } }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Implement nebula-marker handler in worker.ts' }],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'custom_tool_call',
            name: 'apply_patch',
            input: '*** Update File: worker.ts\n+export const worker = true;',
          },
        }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'session_end' } }),
      ].join('\n') + '\n'
    );

    const syncOut = runCli(cliPath, ['sync'], { cwd: repoTwo, env: cliEnv });
    const statusFlushed = runCli(cliPath, ['status'], { cwd: tmpRoot, env: cliEnv });
    console.log('10. sync & status after reconnect:\n' + syncOut.trim() + '\n' + statusFlushed.trim());
    if (!statusFlushed.includes('Events queued: 0')) {
      throw new Error(`Expected Events queued: 0 after sync, got:\n${statusFlushed}`);
    }

    // Check DB invariants (2 projects, 1 file_edit row for 20 edits, no secret leaks, summary contents)
    const snap = await getWorkspaceSnapshot(clerkUserId);
    console.log(
      '11. Projects auto-created:',
      snap.projects.map((p) => `${p.name} (captures=${p.captureCount})`)
    );
    if (snap.projects.length !== 2) {
      throw new Error(`Expected 2 projects on dashboard, got ${snap.projects.length}`);
    }

    const alphaProj = snap.projects.find((p) => p.name.includes('repo-alpha'));
    if (!alphaProj || !alphaProj.whereYouStopped) {
      throw new Error('Expected whereYouStopped summary for repo-alpha');
    }
    console.log('    repo-alpha Where You Stopped:', alphaProj.whereYouStopped);
    if (
      !alphaProj.whereYouStopped.includes('src/auth.ts') ||
      !alphaProj.whereYouStopped.includes('Add webhook parser commit') ||
      !alphaProj.whereYouStopped.toLowerCase().includes('failing command')
    ) {
      throw new Error(`Summary missing expected facts: ${alphaProj.whereYouStopped}`);
    }

    const alphaEdits = await db
      .select()
      .from(captures)
      .where(
        and(
          eq(captures.userId, clerkUserId),
          eq(captures.projectId, alphaProj.id),
          eq(captures.eventType, 'file_edit')
        )
      );
    if (alphaEdits.length !== 1) {
      throw new Error(`Expected 20 edits collapsed into 1 row, got ${alphaEdits.length}`);
    }
    console.log('    20 edits collapsed to 1 row:', alphaEdits[0].content);

    // Check 7b & 7c: zero secret literals + live Preview browser dashboard shows 2 cards newest first + timeline
    const serializedSnap = JSON.stringify(snap);
    if (serializedSnap.includes('sk-') || serializedSnap.includes('ghp_')) {
      throw new Error('SECRET LEAK DETECTED in workspace snapshot!');
    }
    const dashPop = await verifyDashboardInBrowser(clerkSecretKey, clerkUserId, previewUrl, 'populated', [
      'repo-beta',
      'repo-alpha',
    ]);
    console.log(
      '12. Browser dashboard & secret scan passed: cards =',
      dashPop.headings,
      '| zero sk- or ghp_'
    );

    // Check 6a-c: Real MCP Client via Clerk OAuth against PREVIEW /mcp
    const mcpUrl = `${previewUrl}/mcp`;
    console.log('13. Connecting real MCP SDK Client via Clerk OAuth PKCE to', mcpUrl);
    const oauth = await getRealClerkOAuthToken(clerkSecretKey, clerkUserId, mcpUrl);
    oauthAppId = oauth.oauthAppId;

    const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
      requestInit: { headers: previewHeaders({ Authorization: `Bearer ${oauth.accessToken}` }) },
    });
    const mcpClient = new Client({ name: 'preview-e2e-mcp', version: '1.0.0' });
    await mcpClient.connect(transport);

    const listProjRes = await mcpClient.callTool({ name: 'list_projects_status', arguments: {} });
    const listProjJson = JSON.parse((listProjRes.content as Array<{ text: string }>)[0].text);
    console.log(
      '    MCP list_projects_status:',
      listProjJson.projects.map((p: { name: string }) => p.name)
    );
    if (listProjJson.projects.length !== 2) {
      throw new Error('Expected 2 projects from list_projects_status');
    }

    const ctxRes = await mcpClient.callTool({
      name: 'get_task_context',
      arguments: { query: 'repo-alpha' },
    });
    const ctxJson = JSON.parse((ctxRes.content as Array<{ text: string }>)[0].text);
    console.log('    MCP get_task_context whereYouStopped:', ctxJson.whereYouStopped?.text);
    if (!ctxJson.whereYouStopped?.text?.includes('src/auth.ts')) {
      throw new Error('MCP get_task_context missing whereYouStopped text');
    }

    const searchRes = await mcpClient.callTool({
      name: 'search_memory',
      arguments: { query: 'nebula-marker' },
    });
    const searchJson = JSON.parse((searchRes.content as Array<{ text: string }>)[0].text);
    console.log('    MCP search_memory matches:', searchJson.matches.length, '| top:', searchJson.matches[0]?.projectName);
    if (searchJson.matches.length === 0) {
      throw new Error('MCP search_memory returned 0 matches for nebula-marker');
    }
    await mcpClient.close().catch(() => undefined);

    // Check 4d: Rate limit against PREVIEW /api/capture (200 calls from rateToken -> expects 429 after limit)
    console.log('14. Sending 200 requests in 1 minute to preview /api/capture from one connection...');
    let ok200Count = 0;
    let count429 = 0;
    for (let wave = 0; wave < 20; wave++) {
      const responses = await Promise.all(
        Array.from({ length: 10 }, () =>
          fetch(`${previewUrl}/api/capture`, {
            method: 'POST',
            headers: previewHeaders({
              'Content-Type': 'application/json',
              Authorization: `Bearer ${rateToken}`,
            }),
            body: JSON.stringify({
              source: 'git',
              sessionId: 'rate-probe',
              project: { name: 'repo-beta', repoUrl: `https://github.com/e2e/repo-beta-${suffix}.git` },
              events: [],
            }),
          })
        )
      );
      for (const r of responses) {
        if (r.status === 200) ok200Count++;
        else if (r.status === 429) count429++;
      }
    }
    console.log(`    200 requests sent -> ${ok200Count} OK (200), ${count429} Rate Limited (429)`);
    if (count429 === 0 || ok200Count === 0) {
      throw new Error(`Expected both 200 and 429 responses; got ok=${ok200Count}, 429=${count429}`);
    }

    // Check 4b: Revocation blocks sync
    await revokeAgentConnection(clerkUserId, collectorConn.connectionId);
    const beforeRevokeCount = (
      await db.select().from(captures).where(eq(captures.userId, clerkUserId))
    ).length;

    fs.writeFileSync(path.join(repoTwo, 'extra.txt'), 'after revoke\n');
    execFileSync('git', ['add', '.'], { cwd: repoTwo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'Should not upload after revoke'], { cwd: repoTwo, stdio: 'ignore' });
    const revokedSyncOut = runCli(cliPath, ['sync'], { cwd: repoTwo, env: cliEnv });
    const afterRevokeCount = (
      await db.select().from(captures).where(eq(captures.userId, clerkUserId))
    ).length;
    console.log('15. sync after revocation:', revokedSyncOut.trim());
    if (!revokedSyncOut.toLowerCase().includes('revoked') || afterRevokeCount !== beforeRevokeCount) {
      throw new Error('Expected sync to report revoked and insert 0 new captures');
    }

    // Check 1d: Uninstall hooks -> 0
    const uninstallOut = runCli(cliPath, ['uninstall'], { cwd: tmpRoot, env: cliEnv });
    const statusAfterUninstall = runCli(cliPath, ['status'], { cwd: tmpRoot, env: cliEnv });
    console.log('16. uninstall & final status:\n' + uninstallOut.trim() + '\n' + statusAfterUninstall.trim());
    if (!uninstallOut.includes('Hooks installed: 0') || !statusAfterUninstall.includes('Hooks installed: 0')) {
      throw new Error('Expected Hooks installed: 0 after uninstall');
    }

    console.log('\nALL E2E PREVIEW VERIFICATION CHECKS PASSED!');
  } finally {
    if (oauthAppId) {
      await clerkApi(clerkSecretKey, `/oauth_applications/${oauthAppId}`, 'DELETE').catch(() => undefined);
    }
    for (const connId of createdConnectionIds) {
      await db.delete(diagnosticLogs).where(eq(diagnosticLogs.connectionId, connId)).catch(() => undefined);
    }
    if (clerkUserId) {
      await db.delete(agentConnections).where(eq(agentConnections.userId, clerkUserId)).catch(() => undefined);
      await db.delete(projects).where(eq(projects.userId, clerkUserId)).catch(() => undefined);
      await db.delete(memoryEntries).where(eq(memoryEntries.userId, clerkUserId)).catch(() => undefined);
      await clerkApi(clerkSecretKey, `/users/${clerkUserId}`, 'DELETE').catch(() => undefined);
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    await getPool().end().catch(() => undefined);
  }
}

main().catch((err) => {
  console.error('E2E VERIFICATION FAILED:', err);
  process.exit(1);
});
