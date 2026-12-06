import { randomUUID } from 'node:crypto';
import {
  isClerkAuthInfo,
  withClerkMcpAuth,
  type McpAuthOptions,
} from '@clerk/mcp-tools/next';
import { createMcpHandler } from 'mcp-handler';
import { z } from 'zod';
import { recordDiagnosticEvent, type DiagnosticStatus } from '@/lib/diagnostics';
import { mcpAuthOptions, resolveClerkIssuerUrl } from '@/lib/mcp';
import {
  checkUpdateStatusForAgent,
  createTaskForUser,
  ensureOAuthConnectionActive,
  listProjectsStatusForAgent,
  retrieveContextForAgent,
  saveContextUpdateForAgent,
  searchMemoryForAgent,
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

function toolError(errorCode: string, message: string) {
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text: JSON.stringify({ errorCode, message }) }],
  };
}

function isExactAudienceMatch(
  reportedResource: string | undefined,
  expectedResource: string | string[]
): boolean {
  if (!reportedResource) return true;
  if (!URL.canParse(reportedResource)) return false;
  const reportedHref = new URL(reportedResource).href;
  const expectedList = Array.isArray(expectedResource) ? expectedResource : [expectedResource];
  return expectedList.some((exp) => URL.canParse(exp) && new URL(exp).href === reportedHref);
}

export function createAgentMemoryMcpRouteHandlers(options?: {
  authOptions?: Partial<McpAuthOptions>;
  recordDiagnostic?: typeof recordDiagnosticEvent;
}) {
  const mergedAuthOptions = {
    ...mcpAuthOptions,
    ...options?.authOptions,
  } as McpAuthOptions;

  const expectedResourceUrl: string | string[] =
    typeof mergedAuthOptions.resourceUrl === 'string' ||
    Array.isArray(mergedAuthOptions.resourceUrl)
      ? mergedAuthOptions.resourceUrl
      : mcpAuthOptions.resourceUrl;

  const expectedIssuerUrl = resolveClerkIssuerUrl();
  const logDiag = options?.recordDiagnostic ?? recordDiagnosticEvent;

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
    if (!isClerkAuthInfo(authInfo)) {
      return {
        ok: false,
        errorCode: 'UNAUTHORIZED',
        message: 'Valid Clerk OAuth access token required.',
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
        'get_task_context',
        {
          title: 'Get Task Context',
          description:
            'Retrieve project summary, latest "Where you stopped" summary, recent automatic captures, tasks, confirmed checkpoint, and agent instructions.',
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
            'Atomically persist a milestone, task update, unfinished work note, or run_finished signal in Neon Postgres with stable updateId duplicate protection.',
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
            await logDiag({
              requestId,
              operation: 'mcp:tools/call:save_context_update',
              connectionId: auth.connectionId,
              status,
              durationMs: performance.now() - startedAt,
            }).catch(() => undefined);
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
            await logDiag({
              requestId,
              operation: 'mcp:tools/call:check_update_status',
              connectionId: auth.connectionId,
              status: auth.diagStatus,
              durationMs: performance.now() - startedAt,
            }).catch(() => undefined);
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
            await logDiag({
              requestId,
              operation: 'mcp:tools/call:check_update_status',
              connectionId: auth.connectionId,
              status: 'internal_error',
              durationMs: performance.now() - startedAt,
            }).catch(() => undefined);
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
            'Suggest a new task in the workspace (saved as pending_approval so the user retains control over planning).',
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
            await logDiag({
              requestId,
              operation: 'mcp:tools/call:suggest_task',
              connectionId: auth.connectionId,
              status: auth.diagStatus,
              durationMs: performance.now() - startedAt,
            }).catch(() => undefined);
            return toolError(auth.errorCode, auth.message);
          }

          try {
            const created = await createTaskForUser(auth.userId, {
              projectId: args.projectId,
              title: args.title,
              priority: args.priority,
              initialNote: args.initialNote,
              approvalStatus: 'pending_approval',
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
                      message: 'Task suggestion saved for user approval.',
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
            await logDiag({
              requestId,
              operation: 'mcp:tools/call:suggest_task',
              connectionId: auth.connectionId,
              status,
              durationMs: performance.now() - startedAt,
            }).catch(() => undefined);
            return toolError(
              status.toUpperCase(),
              err instanceof Error ? err.message : 'Failed to suggest task'
            );
          }
        }
      );

      server.registerTool(
        'search_memory',
        {
          title: 'Search Memory',
          description:
            'Search across automatic captures and "Where you stopped" summaries for the signed-in user using Postgres full-text search, newest matches first.',
          inputSchema: z.object({
            query: z.string().min(1),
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
            await logDiag({
              requestId,
              operation: 'mcp:tools/call:search_memory',
              connectionId: auth.connectionId,
              status: 'internal_error',
              durationMs: performance.now() - startedAt,
            }).catch(() => undefined);
            return toolError(
              'INTERNAL_ERROR',
              err instanceof Error ? err.message : 'Failed to search memory'
            );
          }
        }
      );

      server.registerTool(
        'list_projects_status',
        {
          title: 'List Projects Status',
          description:
            'List every project for the signed-in user with its latest "Where you stopped" summary and last activity timestamp, newest activity first.',
          inputSchema: z.object({}),
        },
        async (_args, ctx) => {
          const requestId = randomUUID();
          const startedAt = performance.now();
          const auth = await authorizeToolCall(ctx.http?.authInfo);
          if (!auth.ok) {
            await logDiag({
              requestId,
              operation: 'mcp:tools/call:list_projects_status',
              connectionId: auth.connectionId,
              status: auth.diagStatus,
              durationMs: performance.now() - startedAt,
            }).catch(() => undefined);
            return toolError(auth.errorCode, auth.message);
          }

          try {
            const result = await listProjectsStatusForAgent(auth.userId);
            await logDiag({
              requestId,
              operation: 'mcp:tools/call:list_projects_status',
              connectionId: auth.connectionId,
              status: 'ok',
              durationMs: performance.now() - startedAt,
            }).catch(() => undefined);
            return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
          } catch (err) {
            await logDiag({
              requestId,
              operation: 'mcp:tools/call:list_projects_status',
              connectionId: auth.connectionId,
              status: 'internal_error',
              durationMs: performance.now() - startedAt,
            }).catch(() => undefined);
            return toolError(
              'INTERNAL_ERROR',
              err instanceof Error ? err.message : 'Failed to list project statuses'
            );
          }
        }
      );
    },
    {
      serverInfo: {
        name: 'agent-memory',
        version: '0.1.0',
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
    const res = await authedMcpHandler(req);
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
