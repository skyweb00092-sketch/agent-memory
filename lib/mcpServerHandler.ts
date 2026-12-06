import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  isClerkAuthInfo,
  withClerkMcpAuth,
  type McpAuthOptions,
} from '@clerk/mcp-tools/next';
import { createMcpHandler } from 'mcp-handler';
import { z } from 'zod';
import { authenticateCaptureBearer } from '@/lib/authToken';
import { recordDiagnosticEvent, type DiagnosticStatus } from '@/lib/diagnostics';
import { deriveProtectedResourceMetadataUrl, mcpAuthOptions, resolveClerkIssuerUrl } from '@/lib/mcp';
import { DailyCapExceededError } from '@/lib/search/hybrid';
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
} from '@/lib/workspace';

export const MCP_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Mcp-Method, Mcp-Name, Last-Event-ID',
  'Access-Control-Expose-Headers': 'WWW-Authenticate, Mcp-Session-Id',
} as const;

interface DevboxAuthContext {
  userId: string;
  connectionId: string;
}

function toolError(errorCode: string, message: string) {
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text: JSON.stringify({ errorCode, message }) }],
  };
}

function isExactAudienceMatch(reportedResource: string | undefined, expectedResource: string): boolean {
  if (!reportedResource) return true;
  if (!URL.canParse(reportedResource) || !URL.canParse(expectedResource)) return false;
  return new URL(reportedResource).href === new URL(expectedResource).href;
}

export function createAgentMemoryMcpRouteHandlers(options?: {
  authOptions?: Partial<McpAuthOptions>;
  recordDiagnostic?: typeof recordDiagnosticEvent;
}) {
  const mergedAuthOptions = {
    ...mcpAuthOptions,
    ...options?.authOptions,
  } as McpAuthOptions;

  const expectedResourceUrl =
    typeof mergedAuthOptions.resourceUrl === 'string'
      ? mergedAuthOptions.resourceUrl
      : mcpAuthOptions.resourceUrl;

  const expectedIssuerUrl = resolveClerkIssuerUrl();
  const logDiag = options?.recordDiagnostic ?? recordDiagnosticEvent;
  const devboxAls = new AsyncLocalStorage<DevboxAuthContext>();

  async function authorizeToolCall(authInfo: Parameters<typeof isClerkAuthInfo>[0]): Promise<
    | { ok: true; userId: string; connectionId: string }
    | {
        ok: false;
        errorCode: string;
        message: string;
        diagStatus: DiagnosticStatus;
        connectionId?: string;
      }
  > {
    const devboxAuth = devboxAls.getStore();
    if (devboxAuth) {
      return { ok: true, userId: devboxAuth.userId, connectionId: devboxAuth.connectionId };
    }

    if (!isClerkAuthInfo(authInfo)) {
      return {
        ok: false,
        errorCode: 'UNAUTHORIZED',
        message: 'Valid Clerk OAuth access token or devbox token required.',
        diagStatus: 'unauthorized',
      };
    }

    if (
      authInfo.expiresAt !== undefined &&
      (!Number.isFinite(authInfo.expiresAt) || authInfo.expiresAt <= Date.now() / 1000)
    ) {
      return {
        ok: false,
        errorCode: 'TOKEN_EXPIRED',
        message: 'Clerk OAuth access token has expired.',
        diagStatus: 'unauthorized',
      };
    }

    const reportedResource =
      typeof authInfo.resource === 'string' ? authInfo.resource : authInfo.resource?.href;
    if (!isExactAudienceMatch(reportedResource, expectedResourceUrl)) {
      return {
        ok: false,
        errorCode: 'INVALID_AUDIENCE',
        message: 'Token audience does not match this MCP resource.',
        diagStatus: 'forbidden',
      };
    }

    const verifiedIssuer = (authInfo.extra as { auth?: { iss?: string } })?.auth?.iss;
    if (
      expectedIssuerUrl &&
      typeof verifiedIssuer === 'string' &&
      verifiedIssuer.replace(/\/$/, '') !== expectedIssuerUrl
    ) {
      return {
        ok: false,
        errorCode: 'INVALID_ISSUER',
        message: 'Token issuer does not match expected Clerk authorization server.',
        diagStatus: 'unauthorized',
      };
    }

    const userId = authInfo.extra.userId;
    const clientId = authInfo.clientId || 'unknown-client';
    const conn = await ensureOAuthConnectionActive(userId, clientId);
    if (!conn.allowed) {
      return {
        ok: false,
        errorCode: 'REVOKED',
        message: 'This agent connection was disconnected by the user in Agent Memory.',
        diagStatus: 'revoked',
        connectionId: conn.connectionId,
      };
    }

    return { ok: true, userId, connectionId: conn.connectionId };
  }

  // Stateless handler: createMcpHandler instantiates a fresh McpServer and transport per request.
  const mcpHandler = createMcpHandler(
    (server) => {
      server.registerTool(
        'where_did_i_stop',
        {
          title: 'Where Did I Stop',
          description:
            'Retrieve the rule-based where-you-stopped summary, open tasks, recommended next_task, and project profile.',
          inputSchema: z.object({
            project: z.string().optional(),
          }),
        },
        async (args, ctx) => {
          const requestId = randomUUID();
          const startedAt = performance.now();
          const auth = await authorizeToolCall(ctx.http?.authInfo);
          if (!auth.ok) {
            await logDiag({
              requestId,
              operation: 'mcp:tools/call:where_did_i_stop',
              connectionId: auth.connectionId,
              status: auth.diagStatus,
              durationMs: performance.now() - startedAt,
            }).catch(() => undefined);
            return toolError(auth.errorCode, auth.message);
          }

          try {
            const result = await whereDidIStopForAgent({
              userId: auth.userId,
              project: args.project,
            });
            await logDiag({
              requestId,
              operation: 'mcp:tools/call:where_did_i_stop',
              connectionId: auth.connectionId,
              status: 'ok',
              durationMs: performance.now() - startedAt,
            }).catch(() => undefined);
            return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
          } catch (err) {
            const status: DiagnosticStatus =
              err instanceof WorkspaceForbiddenError
                ? 'forbidden'
                : err instanceof WorkspaceNotFoundError
                  ? 'not_found'
                  : 'internal_error';
            return toolError(
              status.toUpperCase(),
              err instanceof Error ? err.message : 'Failed to retrieve summary'
            );
          }
        }
      );

      server.registerTool(
        'search_memory',
        {
          title: 'Search Memory',
          description:
            'Hybrid Postgres FTS + pgvector search across latest project memories with provenance source_event_ids.',
          inputSchema: z.object({
            query: z.string().min(1),
            project: z.string().optional(),
            limit: z.number().int().min(1).max(50).optional(),
          }),
        },
        async (args, ctx) => {
          const requestId = randomUUID();
          const startedAt = performance.now();
          const auth = await authorizeToolCall(ctx.http?.authInfo);
          if (!auth.ok) {
            await logDiag({
              requestId,
              operation: 'mcp:tools/call:search_memory',
              connectionId: auth.connectionId,
              status: auth.diagStatus,
              durationMs: performance.now() - startedAt,
            }).catch(() => undefined);
            return toolError(auth.errorCode, auth.message);
          }

          try {
            const result = await searchMemoryForAgent({
              userId: auth.userId,
              query: args.query,
              project: args.project,
              limit: args.limit,
            });
            await logDiag({
              requestId,
              operation: 'mcp:tools/call:search_memory',
              connectionId: auth.connectionId,
              status: 'ok',
              durationMs: performance.now() - startedAt,
            }).catch(() => undefined);
            return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
          } catch (err) {
            if (err instanceof DailyCapExceededError) {
              return toolError('RATE_LIMITED', err.message);
            }
            const status: DiagnosticStatus =
              err instanceof WorkspaceForbiddenError
                ? 'forbidden'
                : err instanceof WorkspaceNotFoundError
                  ? 'not_found'
                  : 'internal_error';
            return toolError(
              status.toUpperCase(),
              err instanceof Error ? err.message : 'Failed to search memory'
            );
          }
        }
      );

      server.registerTool(
        'create_task',
        {
          title: 'Create Task',
          description:
            'Create a board task via the shared event bus. AI-created tasks land in Triage for human approval.',
          inputSchema: z.object({
            projectId: z.string().min(1),
            title: z.string().min(1),
            description: z.string().optional(),
            priority: z.enum(['urgent', 'high', 'medium', 'low']).optional(),
            initialNote: z.string().optional(),
            identifier: z.string().optional(),
          }),
        },
        async (args, ctx) => {
          const requestId = randomUUID();
          const startedAt = performance.now();
          const auth = await authorizeToolCall(ctx.http?.authInfo);
          if (!auth.ok) {
            return toolError(auth.errorCode, auth.message);
          }

          try {
            const created = await createTaskViaBus(auth.userId, {
              projectId: args.projectId,
              title: args.title,
              description: args.description,
              priority: args.priority,
              initialNote: args.initialNote,
              identifier: args.identifier,
              actorType: 'ai',
              sourceTool: 'mcp',
            });
            await logDiag({
              requestId,
              operation: 'mcp:tools/call:create_task',
              connectionId: auth.connectionId,
              status: 'ok',
              durationMs: performance.now() - startedAt,
            }).catch(() => undefined);
            return { content: [{ type: 'text', text: JSON.stringify(created, null, 2) }] };
          } catch (err) {
            return toolError(
              'INTERNAL_ERROR',
              err instanceof Error ? err.message : 'Failed to create task'
            );
          }
        }
      );

      server.registerTool(
        'update_task',
        {
          title: 'Update Task',
          description:
            'Transition a task workflow state via the shared event bus (recorded in task_activity).',
          inputSchema: z.object({
            taskId: z.string().optional(),
            identifier: z.string().optional(),
            project: z.string().optional(),
            state: z.string().min(1),
          }),
        },
        async (args, ctx) => {
          const requestId = randomUUID();
          const startedAt = performance.now();
          const auth = await authorizeToolCall(ctx.http?.authInfo);
          if (!auth.ok) {
            return toolError(auth.errorCode, auth.message);
          }

          try {
            const updated = await updateTaskStateViaBus(auth.userId, {
              taskId: args.taskId,
              identifier: args.identifier,
              projectId: args.project,
              action: 'update_state',
              state: args.state,
              actorType: 'ai',
              sourceTool: 'mcp',
            });
            await logDiag({
              requestId,
              operation: 'mcp:tools/call:update_task',
              connectionId: auth.connectionId,
              status: 'ok',
              durationMs: performance.now() - startedAt,
            }).catch(() => undefined);
            return { content: [{ type: 'text', text: JSON.stringify(updated, null, 2) }] };
          } catch (err) {
            const status: DiagnosticStatus =
              err instanceof WorkspaceNotFoundError ? 'not_found' : 'internal_error';
            return toolError(
              status.toUpperCase(),
              err instanceof Error ? err.message : 'Failed to update task'
            );
          }
        }
      );

      server.registerTool(
        'list_projects_status',
        {
          title: 'List Projects Status',
          description:
            'List all projects with their latest whereYouStopped summary and recommended next_task.',
          inputSchema: z.object({}),
        },
        async (_args, ctx) => {
          const requestId = randomUUID();
          const startedAt = performance.now();
          const auth = await authorizeToolCall(ctx.http?.authInfo);
          if (!auth.ok) {
            return toolError(auth.errorCode, auth.message);
          }

          const projects = await listProjectsStatusForAgent(auth.userId);
          await logDiag({
            requestId,
            operation: 'mcp:tools/call:list_projects_status',
            connectionId: auth.connectionId,
            status: 'ok',
            durationMs: performance.now() - startedAt,
          }).catch(() => undefined);
          return { content: [{ type: 'text', text: JSON.stringify({ projects }, null, 2) }] };
        }
      );

      server.registerTool(
        'get_task_context',
        {
          title: 'Get Task Context',
          description:
            'Retrieve project summary, whereYouStopped, tasks, last confirmed checkpoint, and agent update instructions.',
          inputSchema: z.object({
            projectId: z.string().optional(),
            taskId: z.string().optional(),
            query: z.string().optional(),
          }),
        },
        async (args, ctx) => {
          const requestId = randomUUID();
          const startedAt = performance.now();
          const auth = await authorizeToolCall(ctx.http?.authInfo);
          if (!auth.ok) {
            await logDiag({
              requestId,
              operation: 'mcp:tools/call:get_task_context',
              connectionId: auth.connectionId,
              status: auth.diagStatus,
              durationMs: performance.now() - startedAt,
            }).catch(() => undefined);
            return toolError(auth.errorCode, auth.message);
          }

          try {
            const result = await retrieveContextForAgent({
              userId: auth.userId,
              projectId: args.projectId,
              taskId: args.taskId,
              query: args.query,
            });
            await logDiag({
              requestId,
              operation: 'mcp:tools/call:get_task_context',
              connectionId: auth.connectionId,
              status: 'ok',
              durationMs: performance.now() - startedAt,
            }).catch(() => undefined);
            return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
          } catch (err) {
            const status: DiagnosticStatus =
              err instanceof WorkspaceForbiddenError
                ? 'forbidden'
                : err instanceof WorkspaceNotFoundError
                  ? 'not_found'
                  : 'internal_error';
            await logDiag({
              requestId,
              operation: 'mcp:tools/call:get_task_context',
              connectionId: auth.connectionId,
              status,
              durationMs: performance.now() - startedAt,
            }).catch(() => undefined);
            return toolError(
              status.toUpperCase(),
              err instanceof Error ? err.message : 'Failed to retrieve context'
            );
          }
        }
      );

      server.registerTool(
        'save_context_update',
        {
          title: 'Save Context Update',
          description:
            'Persist an explicit milestone, task update, or unfinished note to Neon Postgres with idempotency.',
          inputSchema: z.object({
            updateId: z.string().min(1),
            projectId: z.string().min(1),
            taskId: z.string().optional(),
            kind: z.enum(['milestone', 'task_update', 'unfinished_work', 'run_finished']),
            summary: z.string().min(1),
            details: z.string().optional(),
            unfinishedNotes: z.string().optional(),
            suggestedTaskStatus: z.enum(['todo', 'in_progress', 'done', 'blocked']).optional(),
          }),
        },
        async (args, ctx) => {
          const requestId = randomUUID();
          const startedAt = performance.now();
          const auth = await authorizeToolCall(ctx.http?.authInfo);
          if (!auth.ok) {
            await logDiag({
              requestId,
              operation: 'mcp:tools/call:save_context_update',
              connectionId: auth.connectionId,
              status: auth.diagStatus,
              durationMs: performance.now() - startedAt,
            }).catch(() => undefined);
            return toolError(auth.errorCode, auth.message);
          }

          try {
            const result = await saveContextUpdateForAgent({
              userId: auth.userId,
              updateId: args.updateId,
              projectId: args.projectId,
              taskId: args.taskId,
              kind: args.kind,
              summary: args.summary,
              details: args.details,
              unfinishedNotes: args.unfinishedNotes,
              suggestedTaskStatus: args.suggestedTaskStatus,
            });
            await logDiag({
              requestId,
              operation: 'mcp:tools/call:save_context_update',
              connectionId: auth.connectionId,
              status: result.deduplicated ? 'deduplicated' : 'ok',
              durationMs: performance.now() - startedAt,
            }).catch(() => undefined);
            return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
          } catch (err) {
            const status: DiagnosticStatus =
              err instanceof WorkspaceForbiddenError
                ? 'forbidden'
                : err instanceof WorkspaceNotFoundError
                  ? 'not_found'
                  : 'internal_error';
            return toolError(
              status.toUpperCase(),
              err instanceof Error ? err.message : 'Failed to save update'
            );
          }
        }
      );

      server.registerTool(
        'check_update_status',
        {
          title: 'Check Update Status',
          description:
            'Check whether an updateId was committed in Neon Postgres before retrying an uncertain save.',
          inputSchema: z.object({
            updateId: z.string().min(1),
          }),
        },
        async (args, ctx) => {
          const requestId = randomUUID();
          const startedAt = performance.now();
          const auth = await authorizeToolCall(ctx.http?.authInfo);
          if (!auth.ok) {
            return toolError(auth.errorCode, auth.message);
          }

          try {
            const result = await checkUpdateStatusForAgent({
              userId: auth.userId,
              updateId: args.updateId,
            });
            await logDiag({
              requestId,
              operation: 'mcp:tools/call:check_update_status',
              connectionId: auth.connectionId,
              status: 'ok',
              durationMs: performance.now() - startedAt,
            }).catch(() => undefined);
            return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
          } catch (err) {
            return toolError(
              'INTERNAL_ERROR',
              err instanceof Error ? err.message : 'Failed to check update status'
            );
          }
        }
      );

      server.registerTool(
        'suggest_task',
        {
          title: 'Suggest Task',
          description:
            'Suggest a new task in Triage (pending human approval).',
          inputSchema: z.object({
            projectId: z.string().min(1),
            title: z.string().min(1),
            priority: z.enum(['urgent', 'high', 'medium', 'low']).optional(),
            initialNote: z.string().optional(),
          }),
        },
        async (args, ctx) => {
          const requestId = randomUUID();
          const startedAt = performance.now();
          const auth = await authorizeToolCall(ctx.http?.authInfo);
          if (!auth.ok) {
            return toolError(auth.errorCode, auth.message);
          }

          try {
            const created = await createTaskViaBus(auth.userId, {
              projectId: args.projectId,
              title: args.title,
              priority: args.priority,
              initialNote: args.initialNote,
              actorType: 'ai',
              sourceTool: 'mcp',
            });
            await logDiag({
              requestId,
              operation: 'mcp:tools/call:suggest_task',
              connectionId: auth.connectionId,
              status: 'ok',
              durationMs: performance.now() - startedAt,
            }).catch(() => undefined);
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(
                    {
                      status: 'suggested',
                      task: {
                        id: created.id,
                        identifier: created.identifier,
                        title: created.title,
                        approvalStatus: created.approvalStatus,
                      },
                      message: 'Task suggestion saved in Triage for user approval.',
                    },
                    null,
                    2
                  ),
                },
              ],
            };
          } catch (err) {
            const status: DiagnosticStatus =
              err instanceof WorkspaceNotFoundError ? 'not_found' : 'internal_error';
            return toolError(
              status.toUpperCase(),
              err instanceof Error ? err.message : 'Failed to suggest task'
            );
          }
        }
      );
    },
    {
      serverInfo: {
        name: 'agent-memory',
        version: '0.2.0',
      },
    }
  );

  const authedMcpHandler = withClerkMcpAuth(mcpHandler, {
    ...mergedAuthOptions,
    onAuthFailure: (failure, req) => {
      mergedAuthOptions.onAuthFailure?.(failure, req);
      void logDiag({
        operation: 'http:rejected',
        status: failure.reason === 'insufficient_scope' ? 'forbidden' : 'unauthorized',
        durationMs: 0,
      }).catch(() => undefined);
    },
  });

  async function handleWithCors(req: Request): Promise<Response> {
    const authHeader = req.headers.get('authorization');
    let res: Response;

    if (authHeader && authHeader.startsWith('Bearer amc_')) {
      const devboxAuth = await authenticateCaptureBearer(authHeader, 'mcp:read');
      if (!devboxAuth.ok) {
        const metaUrl = deriveProtectedResourceMetadataUrl(expectedResourceUrl);
        const status = devboxAuth.reason === 'forbidden' ? 403 : 401;
        res = new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            error: {
              code: -32001,
              message:
                devboxAuth.reason === 'revoked'
                  ? 'Devbox token revoked'
                  : 'Unauthorized devbox token',
            },
            id: null,
          }),
          {
            status,
            headers: {
              'Content-Type': 'application/json',
              'WWW-Authenticate': `Bearer resource_metadata="${metaUrl}", error="${
                devboxAuth.reason === 'forbidden' ? 'insufficient_scope' : 'invalid_token'
              }", scope="profile"`,
            },
          }
        );
      } else {
        res = await devboxAls.run(
          { userId: devboxAuth.userId, connectionId: devboxAuth.connectionId },
          () => mcpHandler(req)
        );
      }
    } else {
      res = await authedMcpHandler(req);
    }

    const headers = new Headers(res.headers);
    for (const [k, v] of Object.entries(MCP_CORS_HEADERS)) {
      headers.set(k, v);
    }
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  }

  return {
    GET: handleWithCors,
    POST: handleWithCors,
    DELETE: handleWithCors,
    OPTIONS: async () => new Response(null, { status: 204, headers: MCP_CORS_HEADERS }),
  };
}
