import { createHash, randomUUID } from 'node:crypto';
import {
  EVENT_TYPES,
  SOURCE_TOOLS,
  type SessionEventType,
  type SourceTool,
  type UpcastedEvent,
} from './types';

const LEGACY_TYPE_MAP: Record<string, SessionEventType> = {
  start: 'session_start',
  session_started: 'session_start',
  user_prompt: 'prompt',
  user_message: 'prompt',
  prompt: 'prompt',
  tool: 'tool_call',
  tool_use: 'tool_call',
  tool_call: 'tool_call',
  edit: 'file_edit',
  write_file: 'file_edit',
  file_write: 'file_edit',
  apply_patch: 'file_edit',
  file_edit: 'file_edit',
  shell: 'command',
  exec: 'command',
  command_run: 'command',
  command: 'command',
  err: 'error',
  failure: 'error',
  error: 'error',
  assistant: 'assistant_final',
  assistant_message: 'assistant_final',
  final: 'assistant_final',
  assistant_final: 'assistant_final',
  compact: 'compaction',
  pre_compact: 'compaction',
  compaction: 'compaction',
  subagent_spawn: 'subagent_start',
  subagent_start: 'subagent_start',
  subagent_stop: 'subagent_end',
  subagent_end: 'subagent_end',
  task_update: 'task_change',
  task_change: 'task_change',
  git_commit: 'commit',
  commit: 'commit',
  git_branch: 'branch',
  branch: 'branch',
  stop: 'session_end',
  end: 'session_end',
  session_stop: 'session_end',
  session_end: 'session_end',
  idle: 'idle',
};

const SOURCE_TOOL_SET = new Set<string>(SOURCE_TOOLS);
const EVENT_TYPE_SET = new Set<string>(EVENT_TYPES);

export function normalizeSourceTool(raw: unknown): SourceTool {
  if (typeof raw === 'string') {
    const clean = raw.trim().toLowerCase();
    if (clean === 'claude' || clean === 'claudecode') return 'claude_code';
    if (clean === 'agy') return 'antigravity';
    if (SOURCE_TOOL_SET.has(clean)) return clean as SourceTool;
  }
  return 'antigravity';
}

export function normalizeEventType(raw: unknown): SessionEventType {
  if (typeof raw === 'string') {
    const clean = raw.trim().toLowerCase();
    if (EVENT_TYPE_SET.has(clean)) return clean as SessionEventType;
    if (LEGACY_TYPE_MAP[clean]) return LEGACY_TYPE_MAP[clean];
  }
  return 'prompt';
}

export function parseOccurredAt(raw: unknown): Date {
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    return raw;
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw < 1e12 ? raw * 1000 : raw;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) return d;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const d = new Date(raw.trim());
    if (!Number.isNaN(d.getTime())) return d;
  }
  return new Date();
}

export function upcastEvent(rawInput: Record<string, unknown>): UpcastedEvent {
  const rawVersion =
    typeof rawInput.schemaVersion === 'number'
      ? rawInput.schemaVersion
      : typeof rawInput.schema_version === 'number'
        ? rawInput.schema_version
        : rawInput.event_type !== undefined || rawInput.ts !== undefined
          ? 0
          : 1;

  const sourceTool = normalizeSourceTool(
    rawInput.sourceTool ?? rawInput.source_tool ?? rawInput.tool ?? 'antigravity'
  );
  const type = normalizeEventType(rawInput.type ?? rawInput.event_type ?? 'prompt');
  const sessionId = String(
    rawInput.sessionId ?? rawInput.session_id ?? rawInput.conversationId ?? `ses-${randomUUID().slice(0, 8)}`
  );
  const modelNameRaw = rawInput.modelName ?? rawInput.model_name;
  const modelName =
    typeof modelNameRaw === 'string' && modelNameRaw.trim() ? modelNameRaw.trim() : null;
  const deviceIdRaw = rawInput.deviceId ?? rawInput.device_id;
  const deviceId =
    typeof deviceIdRaw === 'string' && deviceIdRaw.trim() ? deviceIdRaw.trim() : null;
  const occurredAt = parseOccurredAt(
    rawInput.occurredAt ?? rawInput.occurred_at ?? rawInput.ts ?? rawInput.timestamp
  );

  let payload: Record<string, unknown>;
  if (rawVersion === 0) {
    const basePayload =
      rawInput.payload && typeof rawInput.payload === 'object'
        ? { ...(rawInput.payload as Record<string, unknown>) }
        : {};
    for (const field of [
      'content',
      'file',
      'files',
      'command',
      'exitCode',
      'message',
      'branch',
      'commitSha',
      'taskId',
      'identifier',
      'state',
      'title',
      'action',
      'embedding',
      'embeddingModel',
    ]) {
      if (rawInput[field] !== undefined && basePayload[field] === undefined) {
        basePayload[field] = rawInput[field];
      }
    }
    basePayload.upcastedFromSchemaVersion = 0;
    payload = basePayload;
  } else {
    payload =
      rawInput.payload && typeof rawInput.payload === 'object'
        ? { ...(rawInput.payload as Record<string, unknown>) }
        : {};
    if (typeof rawInput.content === 'string' && payload.content === undefined) {
      payload.content = rawInput.content;
    }
    if (typeof rawInput.file === 'string' && payload.file === undefined) {
      payload.file = rawInput.file;
    }
    if (typeof rawInput.command === 'string' && payload.command === undefined) {
      payload.command = rawInput.command;
    }
    if (typeof rawInput.branch === 'string' && payload.branch === undefined) {
      payload.branch = rawInput.branch;
    }
    if (typeof rawInput.message === 'string' && payload.message === undefined) {
      payload.message = rawInput.message;
    }
  }

  const generation =
    typeof rawInput.generation === 'number' && Number.isFinite(rawInput.generation)
      ? Math.max(0, Math.floor(rawInput.generation))
      : typeof payload.generation === 'number'
        ? Math.max(0, Math.floor(payload.generation as number))
        : 0;

  const isSubagent = Boolean(
    rawInput.isSubagent ?? rawInput.is_subagent ?? payload.isSubagent ?? payload.is_subagent
  );
  const subagentTypeRaw =
    rawInput.subagentType ?? rawInput.subagent_type ?? payload.subagentType ?? null;
  const subagentType =
    typeof subagentTypeRaw === 'string' && subagentTypeRaw.trim() ? subagentTypeRaw.trim() : null;
  const parentSessionRaw =
    rawInput.parentSessionId ??
    rawInput.parent_session_id ??
    payload.parentSessionId ??
    payload.parent_session_id ??
    null;
  const parentSessionId =
    typeof parentSessionRaw === 'string' && parentSessionRaw.trim()
      ? parentSessionRaw.trim()
      : null;

  const endReasonRaw =
    rawInput.endReason ?? rawInput.end_reason ?? payload.endReason ?? payload.end_reason ?? null;
  const endReason =
    typeof endReasonRaw === 'string' && endReasonRaw.trim() ? endReasonRaw.trim() : null;

  const rawIdemp = rawInput.idempotencyKey ?? rawInput.idempotency_key;
  const idempotencyKey =
    typeof rawIdemp === 'string' && rawIdemp.trim()
      ? rawIdemp.trim()
      : createHash('sha256')
          .update(
            JSON.stringify({
              sourceTool,
              sessionId,
              generation,
              type,
              occurredAt: occurredAt.toISOString(),
              payload,
            })
          )
          .digest('hex');

  return {
    sessionId,
    sourceTool,
    type,
    modelName,
    deviceId,
    payload,
    schemaVersion: 1,
    idempotencyKey,
    occurredAt,
    generation,
    isSubagent,
    subagentType,
    parentSessionId,
    endReason,
  };
}
