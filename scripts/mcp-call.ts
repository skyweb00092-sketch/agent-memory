import '../lib/dbGuardInit';
import { randomUUID } from 'node:crypto';
import { db, getPool } from '../db';
import { projects } from '../db/schema';
import { issueCaptureToken } from '../lib/authToken';
import { createAgentMemoryMcpRouteHandlers } from '../lib/mcpServerHandler';

async function main() {
  const toolName = process.argv[2];
  const argsJson = process.argv[3] || '{}';
  if (!toolName) {
    throw new Error('Usage: npm run mcp:call -- <tool> \'<json>\'');
  }
  const args = JSON.parse(argsJson) as Record<string, unknown>;

  let token = process.env.AM_TOKEN;
  const endpointUrl = process.env.PREVIEW_URL
    ? `${process.env.PREVIEW_URL.replace(/\/$/, '')}/mcp`
    : 'http://127.0.0.1:3000/mcp';

  let tempTokenNeeded = false;
  if (!token) {
    // Resolve userId owning target project or fallback sim user
    let userId = process.env.SIM_USER_ID || 'sim-user-default';
    const [proj] = await db.select().from(projects).limit(1);
    if (proj) userId = proj.userId;
    const issued = await issueCaptureToken(userId, { deviceName: 'mcp-call-cli' });
    token = issued.token;
    tempTokenNeeded = true;
  }

  const rpcReq = new Request(endpointUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
      ...(process.env.VERCEL_PROTECTION_BYPASS_SECRET
        ? { 'x-vercel-protection-bypass': process.env.VERCEL_PROTECTION_BYPASS_SECRET }
        : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: randomUUID(),
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    }),
  });

  const res = process.env.PREVIEW_URL && !tempTokenNeeded
    ? await fetch(endpointUrl, rpcReq)
    : await createAgentMemoryMcpRouteHandlers({ recordDiagnostic: async () => undefined }).POST(
        rpcReq
      );

  const rawText = await res.text();
  if (rawText.includes('data:')) {
    const dataLine = rawText
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim())
      .join('\n');
    const parsed = JSON.parse(dataLine);
    console.log(parsed?.result?.content?.[0]?.text ?? dataLine);
  } else {
    const parsed = JSON.parse(rawText);
    console.log(parsed?.result?.content?.[0]?.text ?? rawText);
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await getPool().end().catch(() => undefined);
  });
