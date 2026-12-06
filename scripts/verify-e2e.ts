import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { eq } from 'drizzle-orm';
import { db, getPool } from '../db';
import { agentConnections, diagnosticLogs, projects } from '../db/schema';
import {
  authorizeAgentConnection,
  createProjectForUser,
  createTaskViaBus,
  revokeAgentConnection,
} from '../lib/workspace';
import { NeonWorkspaceMcpServer } from '../mcp/server';

async function main() {
  const nextUrl = process.env.NEXT_APP_URL ?? 'http://127.0.0.1:3000';
  const testUserId = `e2e-user-${randomUUID().slice(0, 8)}`;
  const mcpServer = new NeonWorkspaceMcpServer({ host: '127.0.0.1', port: 0 });
  let mcpClient: Client | undefined;
  let mcpTransport: StreamableHTTPClientTransport | undefined;
  let connectionId: string | undefined;

  try {
    console.log('1. Verifying Next.js production server & Clerk UI...');
    const homeRes = await fetch(`${nextUrl}/`);
    if (!homeRes.ok) throw new Error(`GET / returned ${homeRes.status}`);
    const homeHtml = await homeRes.text();
    if (!homeHtml.includes('Agent Memory')) {
      throw new Error('Home HTML missing Agent Memory heading');
    }
    console.log('   GET / -> HTTP 200 (Agent Memory + Clerk UI rendered)');

    const unauthApiRes = await fetch(`${nextUrl}/api/workspace`);
    if (unauthApiRes.status !== 401) {
      throw new Error(`Expected 401 from unauthenticated /api/workspace, got ${unauthApiRes.status}`);
    }
    console.log('   GET /api/workspace (unauthenticated) -> HTTP 401 (Clerk auth enforced)');

    console.log('2. Verifying /api/health (Neon Postgres + Clerk env)...');
    const healthRes = await fetch(`${nextUrl}/api/health`);
    if (!healthRes.ok) throw new Error(`GET /api/health returned ${healthRes.status}`);
    const healthJson = await healthRes.json();
    console.log('   /api/health:', JSON.stringify(healthJson));
    if (!healthJson.ok || healthJson.services?.postgres?.status !== 'connected') {
      throw new Error('Neon Postgres health check failed');
    }

    console.log('2b. Verifying hosted /mcp OAuth challenge & discovery metadata...');
    const prmRes = await fetch(`${nextUrl}/.well-known/oauth-protected-resource/mcp`);
    if (!prmRes.ok) {
      throw new Error(`GET /.well-known/oauth-protected-resource/mcp returned ${prmRes.status}`);
    }
    const prmJson = (await prmRes.json()) as {
      resource?: string;
      authorization_servers?: string[];
    };
    console.log('   Protected resource metadata:', JSON.stringify(prmJson));

    const asmRes = await fetch(`${nextUrl}/.well-known/oauth-authorization-server`);
    if (!asmRes.ok) {
      throw new Error(`GET /.well-known/oauth-authorization-server returned ${asmRes.status}`);
    }
    const asmJson = (await asmRes.json()) as { issuer?: string };
    console.log('   Auth server metadata issuer:', asmJson.issuer);

    const mcpChallengeRes = await fetch(`${nextUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'get_task_context', arguments: {} },
      }),
    });
    if (mcpChallengeRes.status !== 401) {
      throw new Error(`Expected 401 OAuth challenge from unauthenticated /mcp, got ${mcpChallengeRes.status}`);
    }
    const wwwAuth = mcpChallengeRes.headers.get('www-authenticate') ?? '';
    console.log('   Unauthenticated POST /mcp -> HTTP 401, WWW-Authenticate:', wwwAuth);

    console.log('3. Verifying live Neon Postgres + MCP server end-to-end...');
    const mcpUrl = await mcpServer.start();
    const project = await createProjectForUser(testUserId, { name: 'e2e-project' });
    await createTaskViaBus(testUserId, {
      projectId: project.id,
      title: 'E2E initial task',
      actorType: 'human',
      sourceTool: 'dashboard',
    });
    const { connection, internalSessionToken } = await authorizeAgentConnection(
      testUserId,
      'e2e-mcp-verifier'
    );
    connectionId = connection.connectionId;

    mcpTransport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${internalSessionToken}`,
        },
      },
    });
    mcpClient = new Client({ name: 'e2e-mcp-verifier', version: '0.1.0' });
    await mcpClient.connect(mcpTransport);

    const ctxResult = await mcpClient.callTool({
      name: 'get_task_context',
      arguments: { projectId: project.id },
    });
    const ctxText = (ctxResult.content as Array<{ text: string }>)[0].text;
    const ctxJson = JSON.parse(ctxText);
    console.log(`   MCP get_task_context -> project="${ctxJson.project.name}", tasks=${ctxJson.tasks.length}`);

    const updateId = `upd-e2e-${randomUUID().slice(0, 8)}`;
    const canarySummary = `CANARY_SECRET_SUMMARY_${randomUUID().slice(0, 8)}`;
    const save1 = await mcpClient.callTool({
      name: 'save_context_update',
      arguments: {
        updateId,
        projectId: project.id,
        taskId: ctxJson.tasks[0].id,
        kind: 'milestone',
        summary: canarySummary,
      },
    });
    const save1Json = JSON.parse((save1.content as Array<{ text: string }>)[0].text);
    console.log(
      `   MCP save_context_update -> checkpoint=${save1Json.checkpointId}, deduplicated=${save1Json.deduplicated}`
    );

    const saveDup = await mcpClient.callTool({
      name: 'save_context_update',
      arguments: {
        updateId,
        projectId: project.id,
        kind: 'milestone',
        summary: canarySummary,
      },
    });
    const saveDupJson = JSON.parse((saveDup.content as Array<{ text: string }>)[0].text);
    if (!saveDupJson.deduplicated) {
      throw new Error('Expected duplicate updateId to be deduplicated');
    }
    console.log(`   MCP duplicate updateId -> deduplicated=${saveDupJson.deduplicated}`);

    const statusCheck = await mcpClient.callTool({
      name: 'check_update_status',
      arguments: { updateId },
    });
    const statusJson = JSON.parse((statusCheck.content as Array<{ text: string }>)[0].text);
    if (statusJson.status !== 'committed') {
      throw new Error(`Expected committed status, got ${statusJson.status}`);
    }
    console.log(`   MCP check_update_status -> status=${statusJson.status}, checkpoint=${statusJson.checkpointId}`);

    await revokeAgentConnection(testUserId, connectionId);
    let rejectedAfterRevoke = false;
    try {
      await mcpClient.callTool({
        name: 'get_task_context',
        arguments: { projectId: project.id },
      });
    } catch {
      rejectedAfterRevoke = true;
    }
    if (!rejectedAfterRevoke) {
      throw new Error('Expected revoked connection to be rejected');
    }
    console.log('   Revoked MCP connection -> rejected immediately');

    const logs = await db
      .select()
      .from(diagnosticLogs)
      .where(eq(diagnosticLogs.connectionId, connectionId));
    const serializedLogs = JSON.stringify(logs);
    if (serializedLogs.includes(canarySummary) || serializedLogs.includes(updateId)) {
      throw new Error('Diagnostic log leaked user content');
    }
    console.log(`   Neon diagnostic_logs -> ${logs.length} privacy-safe entries, 0 canary leaks`);
  } finally {
    await mcpTransport?.close().catch(() => undefined);
    await mcpClient?.close().catch(() => undefined);
    await mcpServer.stop().catch(() => undefined);

    if (connectionId) {
      await db.delete(diagnosticLogs).where(eq(diagnosticLogs.connectionId, connectionId)).catch(() => undefined);
    }
    await db.delete(agentConnections).where(eq(agentConnections.userId, testUserId)).catch(() => undefined);
    await db.delete(projects).where(eq(projects.userId, testUserId)).catch(() => undefined);
    await getPool().end().catch(() => undefined);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
