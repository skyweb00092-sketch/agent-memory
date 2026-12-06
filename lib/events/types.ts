export const SOURCE_TOOLS = [
  'antigravity',
  'codex',
  'claude_code',
  'cursor',
  'git',
  'mcp',
  'dashboard',
  'wrapper',
] as const;

export type SourceTool = (typeof SOURCE_TOOLS)[number];

export const EVENT_TYPES = [
  'session_start',
  'prompt',
  'tool_call',
  'file_edit',
  'command',
  'error',
  'assistant_final',
  'compaction',
  'subagent_start',
  'subagent_end',
  'task_change',
  'commit',
  'branch',
  'session_end',
  'idle',
] as const;

export type SessionEventType = (typeof EVENT_TYPES)[number];

export interface IncomingEventInput {
  sessionId: string;
  sourceTool: SourceTool;
  type: SessionEventType;
  modelName?: string | null;
  deviceId?: string | null;
  deviceName?: string | null;
  payload: Record<string, unknown>;
  schemaVersion?: number;
  idempotencyKey?: string;
  occurredAt?: string | Date;
  generation?: number;
  isSubagent?: boolean;
  subagentType?: string | null;
  parentSessionId?: string | null;
  endReason?: string | null;
}

export interface UpcastedEvent {
  sessionId: string;
  sourceTool: SourceTool;
  type: SessionEventType;
  modelName: string | null;
  deviceId: string | null;
  payload: Record<string, unknown>;
  schemaVersion: 1;
  idempotencyKey: string;
  occurredAt: Date;
  generation: number;
  isSubagent: boolean;
  subagentType: string | null;
  parentSessionId: string | null;
  endReason: string | null;
}

export interface InsertedSessionEvent {
  id: string;
  userId: string;
  projectId: string;
  sessionId: string;
  seq: number;
  sourceTool: SourceTool;
  type: SessionEventType;
  modelName: string | null;
  deviceId: string | null;
  payload: Record<string, unknown>;
  schemaVersion: number;
  idempotencyKey: string;
  occurredAt: Date;
  createdAt: Date;
}

export const IDLE_TIMEOUT_MS = 15 * 60 * 1000;
export const CRASH_TIMEOUT_MS = 2 * 60 * 60 * 1000;
