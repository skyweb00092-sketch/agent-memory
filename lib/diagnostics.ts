import { randomUUID } from 'node:crypto';
import { db } from '@/db';
import { diagnosticLogs } from '@/db/schema';

export type DiagnosticStatus =
  | 'ok'
  | 'deduplicated'
  | 'unauthorized'
  | 'revoked'
  | 'forbidden'
  | 'not_found'
  | 'rate_limited'
  | 'temporary_error'
  | 'unknown_status'
  | 'invalid_request'
  | 'internal_error';

const ALLOWED_OPERATIONS = new Set<string>([
  'mcp:initialize',
  'mcp:notifications/initialized',
  'mcp:tools/list',
  'mcp:tools/call:get_task_context',
  'mcp:tools/call:save_context_update',
  'mcp:tools/call:check_update_status',
  'mcp:tools/call:suggest_task',
  'mcp:tools/call:search_memory',
  'mcp:tools/call:list_projects_status',
  'mcp:tools/call:unknown',
  'mcp:ping',
  'mcp:other',
  'api:capture',
  'http:get_sse',
  'http:delete_session',
  'http:rejected',
]);

export function sanitizeOperationName(rawOperation: string): string {
  if (ALLOWED_OPERATIONS.has(rawOperation)) {
    return rawOperation;
  }
  if (rawOperation.startsWith('mcp:tools/call:')) {
    return 'mcp:tools/call:unknown';
  }
  return 'mcp:other';
}

export async function recordDiagnosticEvent(input: {
  requestId?: string;
  operation: string;
  connectionId?: string;
  status: DiagnosticStatus;
  durationMs: number;
}): Promise<void> {
  const requestId = input.requestId ?? randomUUID();
  const operation = sanitizeOperationName(input.operation);
  const connectionId =
    input.connectionId && input.connectionId.startsWith('conn-')
      ? input.connectionId
      : 'unauthenticated';

  await db.insert(diagnosticLogs).values({
    requestId,
    operation,
    connectionId,
    status: input.status,
    durationMs: Math.max(0, Math.round(input.durationMs)),
    retentionNote: 'mvp-14d-routine-60d-reported',
  });
}
