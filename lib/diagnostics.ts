import { randomUUID } from 'node:crypto';
import { db } from '@/db';
import { diagnosticLogs } from '@/db/schema';

export type DiagnosticOperation =
  | 'mcp:initialize'
  | 'mcp:tools/list'
  | 'mcp:tools/call:get_task_context'
  | 'mcp:tools/call:save_context_update'
  | 'mcp:tools/call:check_update_status'
  | 'mcp:tools/call:suggest_task'
  | 'mcp:tools/call:where_did_i_stop'
  | 'mcp:tools/call:search_memory'
  | 'mcp:tools/call:create_task'
  | 'mcp:tools/call:update_task'
  | 'mcp:tools/call:list_projects_status'
  | 'capture.ingest'
  | 'consumer.board'
  | 'consumer.memory'
  | 'consumer.summary'
  | 'recall.session_start'
  | 'recall.prompt'
  | 'mcp:other'
  | 'http:rejected';

export type DiagnosticStatus =
  | 'ok'
  | 'deduplicated'
  | 'rate_limited'
  | 'unauthorized'
  | 'revoked'
  | 'forbidden'
  | 'not_found'
  | 'invalid_request'
  | 'internal_error';

const ALLOWED_OPERATIONS = new Set<DiagnosticOperation>([
  'mcp:initialize',
  'mcp:tools/list',
  'mcp:tools/call:get_task_context',
  'mcp:tools/call:save_context_update',
  'mcp:tools/call:check_update_status',
  'mcp:tools/call:suggest_task',
  'mcp:tools/call:where_did_i_stop',
  'mcp:tools/call:search_memory',
  'mcp:tools/call:create_task',
  'mcp:tools/call:update_task',
  'mcp:tools/call:list_projects_status',
  'capture.ingest',
  'consumer.board',
  'consumer.memory',
  'consumer.summary',
  'recall.session_start',
  'recall.prompt',
  'mcp:other',
  'http:rejected',
]);

const ALLOWED_STATUSES = new Set<DiagnosticStatus>([
  'ok',
  'deduplicated',
  'rate_limited',
  'unauthorized',
  'revoked',
  'forbidden',
  'not_found',
  'invalid_request',
  'internal_error',
]);

export function sanitizeOperation(raw: string): DiagnosticOperation {
  if (ALLOWED_OPERATIONS.has(raw as DiagnosticOperation)) {
    return raw as DiagnosticOperation;
  }
  return 'mcp:other';
}

export async function recordDiagnosticEvent(input: {
  requestId?: string;
  operation: DiagnosticOperation;
  connectionId?: string | null;
  status: DiagnosticStatus;
  durationMs: number;
}): Promise<void> {
  const safeOp = sanitizeOperation(input.operation);
  const safeStatus = ALLOWED_STATUSES.has(input.status) ? input.status : 'internal_error';
  const safeConnectionId =
    input.connectionId && /^[a-zA-Z0-9_-]{3,64}$/.test(input.connectionId)
      ? input.connectionId
      : 'anonymous';

  await db.insert(diagnosticLogs).values({
    requestId: input.requestId ?? randomUUID(),
    operation: safeOp,
    connectionId: safeConnectionId,
    status: safeStatus,
    durationMs: Math.max(0, Math.round(input.durationMs)),
    retentionNote: 'mvp-14d-routine-60d-reported',
  });
}
