import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import http, { type IncomingMessage } from 'node:http';
import { createClerkClient } from '@clerk/nextjs/server';
import {
  fetchAuthorizationServerMetadata,
  generateProtectedResourceMetadata,
  isClerkAuthInfo,
  metadataCorsHeaders,
  toClerkAuthInfo,
} from '@clerk/mcp-tools/server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { authenticateCaptureBearer } from '../lib/authToken';
import {
  recordDiagnosticEvent,
  sanitizeOperation,
  type DiagnosticOperation,
  type DiagnosticStatus,
} from '../lib/diagnostics';
import {
  deriveProtectedResourceMetadataUrl,
  resolveClerkIssuerUrl,
  resolveMcpResourceUrl,
} from '../lib/mcp';
import {
  checkUpdateStatusForAgent,
  createTaskViaBus,
  ensureOAuthConnectionActive,
  listProjectsStatusForAgent,
  retrieveContextForAgent,
  saveContextUpdateForAgent,
  searchMemoryForAgent,
  updateTaskStateViaBus,
  whereDidIStopForAgent,
  WorkspaceForbiddenError,
  WorkspaceNotFoundError,
} from '../lib/workspace';

interface McpRequestContext {
  requestId: string;
  userId: string;
  connectionId: string;
  statusOverride?: DiagnosticStatus;
}

interface SessionEntry {
  transport: StreamableHTTPServerTransport;
  mcpServer: McpServer;
  connectionId: string;
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function extractSafeOperation(parsedBody: unknown): DiagnosticOperation {
  if (!parsedBody || typeof parsedBody !== 'object') return 'mcp:other';
  const msg = parsedBody as { method?: unknown; params?: { name?: unknown } };
  if (typeof msg.method !== 'string') return 'mcp:other';
  if (msg.method === 'tools/call') {
    const toolName = typeof msg.params?.name === 'string' ? msg.params.name : 'unknown';
    return sanitizeOperation(`mcp:tools/call:${toolName}`);
  }
  return sanitizeOperation(`mcp:${msg.method}`);
}

export class NeonWorkspaceMcpServer {
  private readonly als = new AsyncLocalStorage<McpRequestContext>();
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly host: string;
  private readonly port: number;
  private readonly resourceUrlOverride?: string;
  private httpServer?: http.Server;
  private boundUrl?: string;

  constructor(options?: { host?: string; port?: number; resourceUrl?: string }) {
    this.host = options?.host ?? '127.0.0.1';
    this.port = options?.port ?? Number(process.env.MCP_PORT ?? 3100);
    this.resourceUrlOverride = options?.resourceUrl;
  }

  get url(): string {
    if (!this.boundUrl) throw new Error('MCP server is not running');
    return this.boundUrl;
  }

  private getEffectiveResourceUrl(): string {
    return this.resourceUrlOverride ?? resolveMcpResourceUrl();
  }

  private async authenticateRequest(req: IncomingMessage, requestUrl: string): Promise<
    | { ok: true; userId: string; connectionId: string }
    | { ok: false; reason: 'unauthorized' | 'revoked' | 'forbidden'; connectionId?: string }
  > {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return { ok: false, reason: 'unauthorized' };
    }

    // Preserve existing local agent_connections / devbox capture_tokens Bearer auth.
    const localAuth = await authenticateCaptureBearer(authHeader, 'mcp:read');
    if (localAuth.ok) {
      return { ok: true, userId: localAuth.userId, connectionId: localAuth.connectionId };
    }
    if (localAuth.reason === 'revoked' || localAuth.reason === 'forbidden') {
      return {
        ok: false,
        reason: localAuth.reason,
        connectionId: localAuth.connectionId,
      };
    }

    // Verify Clerk OAuth 2.1 access tokens (rejecting session tokens and wrong-audience/issuer/expired tokens).
    const secretKey = process.env.CLERK_SECRET_KEY;
    const publishableKey = process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
    if (!secretKey || !publishableKey) {
      return { ok: false, reason: 'unauthorized' };
    }

    try {
      const resourceUrl = this.getEffectiveResourceUrl();
      const clerk = createClerkClient({ secretKey, publishableKey });
      const webReq = new Request(requestUrl, {
        method: req.method ?? 'POST',
        headers: { authorization: authHeader },
      });
      const requestState = await clerk.authenticateRequest(webReq, {
        acceptsToken: 'oauth_token',
        audience: resourceUrl,
      });
      if (!requestState.isAuthenticated) {
        return { ok: false, reason: 'unauthorized' };
      }

      const authInfo = toClerkAuthInfo(requestState.toAuth(), requestState.token);
      if (!isClerkAuthInfo(authInfo)) {
        return { ok: false, reason: 'unauthorized' };
      }
      if (!authInfo.scopes.includes('profile')) {
        return { ok: false, reason: 'forbidden' };
      }

      const expectedIssuer = resolveClerkIssuerUrl(publishableKey);
      const verifiedIssuer = (authInfo.extra as { auth?: { iss?: string } })?.auth?.iss;
      if (
        expectedIssuer &&
        typeof verifiedIssuer === 'string' &&
        verifiedIssuer.replace(/\/$/, '') !== expectedIssuer
      ) {
        return { ok: false, reason: 'unauthorized' };
      }

      const conn = await ensureOAuthConnectionActive(authInfo.extra.userId, authInfo.clientId);
      if (!conn.allowed) {
        return { ok: false, reason: 'revoked', connectionId: conn.connectionId };
      }
      return { ok: true, userId: authInfo.extra.userId, connectionId: conn.connectionId };
    } catch {
      return { ok: false, reason: 'unauthorized' };
    }
  }

  private createMcpServer(): McpServer {
    const server = new McpServer({
      name: 'agent-memory-mcp',
      version: '0.1.0',
    });

    server.registerTool(
      'get_task_context',
      {
        title: 'Get Task Context',
        description:
          'Retrieve project summary, task context, last confirmed checkpoint, and agent update instructions from Neon Postgres.',
        inputSchema: {
          projectId: z.string().optional(),
          taskId: z.string().optional(),
          query: z.string().optional(),
        },
      },
      async (args) => {
        const ctx = this.als.getStore();
        if (!ctx) return this.toolError('INTERNAL_ERROR', 'Missing context', 'internal_error');
        try {
          const result = await retrieveContextForAgent({
            userId: ctx.userId,
            projectId: args.projectId,
            taskId: args.taskId,
            query: args.query,
          });
          ctx.statusOverride = 'ok';
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return this.mapError(err, ctx);
        }
      }
    );

    server.registerTool(
      'save_context_update',
      {
        title: 'Save Context Update',
        description:
          'Atomically persist a milestone, task update, unfinished work note, or run_finished signal in Neon Postgres with stable updateId deduplication.',
        inputSchema: {
          updateId: z.string().min(1),
          projectId: z.string().min(1),
          taskId: z.string().optional(),
          kind: z.enum(['milestone', 'task_update', 'unfinished_work', 'run_finished']),
          summary: z.string().min(1),
          details: z.string().optional(),
          unfinishedNotes: z.string().optional(),
          suggestedTaskStatus: z.enum(['todo', 'in_progress', 'done', 'blocked']).optional(),
        },
      },
      async (args) => {
        const ctx = this.als.getStore();
        if (!ctx) return this.toolError('INTERNAL_ERROR', 'Missing context', 'internal_error');
        try {
          const result = await saveContextUpdateForAgent({
            userId: ctx.userId,
            updateId: args.updateId,
            projectId: args.projectId,
            taskId: args.taskId,
            kind: args.kind,
            summary: args.summary,
            details: args.details,
            unfinishedNotes: args.unfinishedNotes,
            suggestedTaskStatus: args.suggestedTaskStatus,
          });
          ctx.statusOverride = result.deduplicated ? 'deduplicated' : 'ok';
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return this.mapError(err, ctx);
        }
      }
    );

    server.registerTool(
      'check_update_status',
      {
        title: 'Check Update Status',
        description:
          'Check whether an updateId was committed in Neon Postgres before retrying an uncertain save.',
        inputSchema: {
          updateId: z.string().min(1),
        },
      },
      async (args) => {
        const ctx = this.als.getStore();
        if (!ctx) return this.toolError('INTERNAL_ERROR', 'Missing context', 'internal_error');
        try {
          const result = await checkUpdateStatusForAgent({
            userId: ctx.userId,
            updateId: args.updateId,
          });
          ctx.statusOverride = 'ok';
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return this.mapError(err, ctx);
        }
      }
    );

    server.registerTool(
      'where_did_i_stop',
      {
        title: 'Where Did I Stop',
        description: 'Retrieve rule-based summary, open tasks, next_task, and profile.',
        inputSchema: { project: z.string().optional() },
      },
      async (args) => {
        const ctx = this.als.getStore();
        if (!ctx) return this.toolError('INTERNAL_ERROR', 'Missing context', 'internal_error');
        try {
          const result = await whereDidIStopForAgent({ userId: ctx.userId, project: args.project });
          ctx.statusOverride = 'ok';
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return this.mapError(err, ctx);
        }
      }
    );

    server.registerTool(
      'search_memory',
      {
        title: 'Search Memory',
        description: 'Hybrid FTS + pgvector search across latest project memories.',
        inputSchema: {
          query: z.string().min(1),
          project: z.string().optional(),
          limit: z.number().int().min(1).max(50).optional(),
        },
      },
      async (args) => {
        const ctx = this.als.getStore();
        if (!ctx) return this.toolError('INTERNAL_ERROR', 'Missing context', 'internal_error');
        try {
          const result = await searchMemoryForAgent({
            userId: ctx.userId,
            query: args.query,
            project: args.project,
            limit: args.limit,
          });
          ctx.statusOverride = 'ok';
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return this.mapError(err, ctx);
        }
      }
    );

    server.registerTool(
      'create_task',
      {
        title: 'Create Task',
        description: 'Create a board task in Triage via the shared event bus.',
        inputSchema: {
          projectId: z.string().min(1),
          title: z.string().min(1),
          priority: z.enum(['urgent', 'high', 'medium', 'low']).optional(),
          initialNote: z.string().optional(),
        },
      },
      async (args) => {
        const ctx = this.als.getStore();
        if (!ctx) return this.toolError('INTERNAL_ERROR', 'Missing context', 'internal_error');
        try {
          const created = await createTaskViaBus(ctx.userId, {
            projectId: args.projectId,
            title: args.title,
            priority: args.priority,
            initialNote: args.initialNote,
            actorType: 'ai',
            sourceTool: 'mcp',
          });
          ctx.statusOverride = 'ok';
          return { content: [{ type: 'text', text: JSON.stringify(created, null, 2) }] };
        } catch (err) {
          return this.mapError(err, ctx);
        }
      }
    );

    server.registerTool(
      'update_task',
      {
        title: 'Update Task',
        description: 'Update task state via the shared event bus.',
        inputSchema: {
          taskId: z.string().optional(),
          identifier: z.string().optional(),
          project: z.string().optional(),
          state: z.string().min(1),
        },
      },
      async (args) => {
        const ctx = this.als.getStore();
        if (!ctx) return this.toolError('INTERNAL_ERROR', 'Missing context', 'internal_error');
        try {
          const updated = await updateTaskStateViaBus(ctx.userId, {
            taskId: args.taskId,
            identifier: args.identifier,
            projectId: args.project,
            action: 'update_state',
            state: args.state,
            actorType: 'ai',
            sourceTool: 'mcp',
          });
          ctx.statusOverride = 'ok';
          return { content: [{ type: 'text', text: JSON.stringify(updated, null, 2) }] };
        } catch (err) {
          return this.mapError(err, ctx);
        }
      }
    );

    server.registerTool(
      'list_projects_status',
      {
        title: 'List Projects Status',
        description: 'List projects ordered by recent activity with whereYouStopped summaries.',
        inputSchema: {},
      },
      async () => {
        const ctx = this.als.getStore();
        if (!ctx) return this.toolError('INTERNAL_ERROR', 'Missing context', 'internal_error');
        const projects = await listProjectsStatusForAgent(ctx.userId);
        ctx.statusOverride = 'ok';
        return { content: [{ type: 'text', text: JSON.stringify({ projects }, null, 2) }] };
      }
    );

    return server;
  }

  private mapError(err: unknown, ctx: McpRequestContext) {
    if (err instanceof WorkspaceForbiddenError) {
      return this.toolError('FORBIDDEN', err.message, 'forbidden', ctx);
    }
    if (err instanceof WorkspaceNotFoundError) {
      return this.toolError('NOT_FOUND', err.message, 'not_found', ctx);
    }
    return this.toolError('INTERNAL_ERROR', 'Database or server error', 'internal_error', ctx);
  }

  private toolError(
    errorCode: string,
    message: string,
    diagnosticStatus: DiagnosticStatus,
    ctx?: McpRequestContext
  ) {
    if (ctx) ctx.statusOverride = diagnosticStatus;
    return {
      isError: true,
      content: [{ type: 'text' as const, text: JSON.stringify({ errorCode, message }) }],
    };
  }

  async start(): Promise<string> {
    if (this.httpServer) return this.url;

    this.httpServer = http.createServer(async (req, res) => {
      const requestId = randomUUID();
      const startedAt = performance.now();
      const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? this.host}`);

      if (reqUrl.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, service: 'agent-memory-mcp' }));
        return;
      }

      if (
        reqUrl.pathname === '/.well-known/oauth-protected-resource/mcp' ||
        reqUrl.pathname === '/.well-known/oauth-protected-resource'
      ) {
        if (req.method === 'OPTIONS') {
          res.writeHead(200, metadataCorsHeaders);
          res.end();
          return;
        }
        const resourceUrl = this.getEffectiveResourceUrl();
        const publishableKey = process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
        const authServerUrl = resolveClerkIssuerUrl(publishableKey);
        if (!authServerUrl) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Clerk issuer or publishable key not configured' }));
          return;
        }
        const body = generateProtectedResourceMetadata({
          resourceUrl,
          authServerUrl,
          properties: { scopes_supported: ['profile'] },
        });
        res.writeHead(200, { 'Content-Type': 'application/json', ...metadataCorsHeaders });
        res.end(JSON.stringify(body));
        return;
      }

      if (reqUrl.pathname === '/.well-known/oauth-authorization-server') {
        if (req.method === 'OPTIONS') {
          res.writeHead(200, metadataCorsHeaders);
          res.end();
          return;
        }
        const publishableKey = process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
        if (!publishableKey) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY not configured' }));
          return;
        }
        try {
          const metadata = await fetchAuthorizationServerMetadata({ publishableKey });
          res.writeHead(200, { 'Content-Type': 'application/json', ...metadataCorsHeaders });
          res.end(JSON.stringify(metadata));
        } catch {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Failed to load Clerk authorization server metadata' }));
        }
        return;
      }

      if (reqUrl.pathname !== '/mcp') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
        return;
      }

      const authResult = await this.authenticateRequest(req, reqUrl.toString());
      if (!authResult.ok) {
        await recordDiagnosticEvent({
          requestId,
          operation: 'http:rejected',
          connectionId: authResult.connectionId,
          status: authResult.reason,
          durationMs: performance.now() - startedAt,
        }).catch(() => undefined);

        const metadataUrl = deriveProtectedResourceMetadataUrl(this.getEffectiveResourceUrl());
        const statusCode = authResult.reason === 'forbidden' ? 403 : 401;
        res.writeHead(statusCode, {
          'Content-Type': 'application/json',
          'WWW-Authenticate': `Bearer resource_metadata="${metadataUrl}", scope="profile"`,
        });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: {
              code: -32001,
              message:
                authResult.reason === 'revoked'
                  ? 'Agent connection has been revoked'
                  : 'Unauthorized agent connection',
            },
            id: null,
          })
        );
        return;
      }

      try {
        if (req.method === 'POST') {
          const parsedBody = await readJsonBody(req);
          const operation = extractSafeOperation(parsedBody);
          const sessionIdHeader = req.headers['mcp-session-id'];
          const sessionId = typeof sessionIdHeader === 'string' ? sessionIdHeader : undefined;

          const ctx: McpRequestContext = {
            requestId,
            userId: authResult.userId,
            connectionId: authResult.connectionId,
          };

          let transport: StreamableHTTPServerTransport;
          if (sessionId) {
            const existing = this.sessions.get(sessionId);
            if (!existing) {
              res.writeHead(404, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'Unknown MCP session' }));
              return;
            }
            if (existing.connectionId !== authResult.connectionId) {
              res.writeHead(403, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'Session does not match connection' }));
              return;
            }
            transport = existing.transport;
          } else {
            const mcpServer = this.createMcpServer();
            const newTransport = new StreamableHTTPServerTransport({
              sessionIdGenerator: () => randomUUID(),
              enableJsonResponse: true,
              onsessioninitialized: (sid) => {
                this.sessions.set(sid, {
                  transport: newTransport,
                  mcpServer,
                  connectionId: authResult.connectionId,
                });
              },
              onsessionclosed: (sid) => {
                this.sessions.delete(sid);
              },
            });
            await mcpServer.connect(newTransport);
            transport = newTransport;
          }

          await this.als.run(ctx, async () => {
            await transport.handleRequest(req, res, parsedBody);
          });

          await recordDiagnosticEvent({
            requestId,
            operation,
            connectionId: authResult.connectionId,
            status: ctx.statusOverride ?? (res.statusCode >= 400 ? 'invalid_request' : 'ok'),
            durationMs: performance.now() - startedAt,
          }).catch(() => undefined);
          return;
        }

        if (req.method === 'GET' || req.method === 'DELETE') {
          const sessionIdHeader = req.headers['mcp-session-id'];
          const sessionId = typeof sessionIdHeader === 'string' ? sessionIdHeader : undefined;
          const existing = sessionId ? this.sessions.get(sessionId) : undefined;
          if (!existing || existing.connectionId !== authResult.connectionId) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Unknown MCP session' }));
            return;
          }
          await existing.transport.handleRequest(req, res);
          return;
        }

        res.writeHead(405, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Method not allowed' }));
      } catch {
        await recordDiagnosticEvent({
          requestId,
          operation: 'mcp:other',
          connectionId: authResult.connectionId,
          status: 'internal_error',
          durationMs: performance.now() - startedAt,
        }).catch(() => undefined);
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Internal server error' }));
        }
      }
    });

    await new Promise<void>((resolve, reject) => {
      this.httpServer!.once('error', reject);
      this.httpServer!.listen(this.port, this.host, () => {
        const addr = this.httpServer!.address();
        if (addr && typeof addr === 'object') {
          this.boundUrl = `http://${this.host}:${addr.port}/mcp`;
        }
        resolve();
      });
    });

    return this.url;
  }

  async stop(): Promise<void> {
    for (const session of this.sessions.values()) {
      await session.transport.close().catch(() => undefined);
      await session.mcpServer.close().catch(() => undefined);
    }
    this.sessions.clear();
    if (this.httpServer) {
      const server = this.httpServer;
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections?.();
      });
      this.httpServer = undefined;
      this.boundUrl = undefined;
    }
  }
}

const isEntrypoint =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  (process.argv[1].endsWith('mcp/server.ts') || process.argv[1].endsWith('mcp/server.js'));

if (isEntrypoint) {
  const srv = new NeonWorkspaceMcpServer();
  srv.start().then((url) => {
    console.log(`Agent Memory MCP Server listening at ${url}`);
  });
}
