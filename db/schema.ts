import {
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export interface ConfirmedCheckpointData {
  checkpointId: string;
  sequence: number;
  updateId: string;
  kind: 'milestone' | 'task_update' | 'unfinished_work' | 'run_finished';
  summary: string;
  confirmedAt: string;
  taskId?: string;
}

export const projects = pgTable(
  'projects',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    name: text('name').notNull(),
    summary: text('summary').notNull(),
    repoUrl: text('repo_url'),
    localPathHint: text('local_path_hint'),
    lastConfirmedCheckpoint: jsonb('last_confirmed_checkpoint').$type<ConfirmedCheckpointData | null>(),
    nextCheckpointSeq: integer('next_checkpoint_seq').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('projects_user_repo_idx').on(table.userId, table.repoUrl)]
);

export const tasks = pgTable('tasks', {
  id: text('id').primaryKey(),
  projectId: text('project_id')
    .notNull()
    .references(() => projects.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull(),
  identifier: text('identifier').notNull(),
  title: text('title').notNull(),
  status: text('status').notNull().default('todo'),
  priority: text('priority').notNull().default('medium'),
  contextNotes: jsonb('context_notes').$type<string[]>().notNull().default([]),
  unfinishedNotes: jsonb('unfinished_notes').$type<string[]>().notNull().default([]),
  approvalStatus: text('approval_status').notNull().default('user_approved'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const contextUpdates = pgTable(
  'context_updates',
  {
    id: serial('id').primaryKey(),
    updateId: text('update_id').notNull(),
    userId: text('user_id').notNull(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    taskId: text('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    kind: text('kind').notNull(),
    summary: text('summary').notNull(),
    details: text('details'),
    unfinishedNotes: text('unfinished_notes'),
    suggestedTaskStatus: text('suggested_task_status'),
    outcome: text('outcome').notNull().default('committed'),
    checkpointId: text('checkpoint_id').notNull(),
    sequence: integer('sequence').notNull(),
    savedAt: timestamp('saved_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('context_updates_user_update_uidx').on(table.userId, table.updateId),
  ]
);

export const agentConnections = pgTable('agent_connections', {
  connectionId: text('connection_id').primaryKey(),
  userId: text('user_id').notNull(),
  agentName: text('agent_name').notNull(),
  tokenHash: text('token_hash').notNull(),
  status: text('status').notNull().default('active'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
});

/**
 * Privacy-safe server-side MCP diagnostics.
 * Stores ONLY requestId, allowlisted operation, opaque connectionId, safe status,
 * durationMs, and retentionNote — never user context, payloads, or work logs.
 */
export const diagnosticLogs = pgTable(
  'diagnostic_logs',
  {
    requestId: text('request_id').primaryKey(),
    timestamp: timestamp('timestamp', { withTimezone: true }).notNull().defaultNow(),
    operation: text('operation').notNull(),
    connectionId: text('connection_id').notNull(),
    status: text('status').notNull(),
    durationMs: integer('duration_ms').notNull(),
    retentionNote: text('retention_note').notNull().default('mvp-14d-routine-60d-reported'),
  },
  (table) => [
    index('diagnostic_logs_conn_op_ts_idx').on(
      table.connectionId,
      table.operation,
      table.timestamp
    ),
  ]
);

export type CaptureSource = 'claude_code' | 'codex' | 'git' | 'manual';
export type CaptureEventType =
  | 'prompt'
  | 'tool_use'
  | 'file_edit'
  | 'command'
  | 'error'
  | 'commit'
  | 'session_end'
  | 'note';
export type SessionStatus = 'active' | 'idle' | 'ended';

export const sessions = pgTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    source: text('source').$type<CaptureSource>().notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    lastEventAt: timestamp('last_event_at', { withTimezone: true }).notNull().defaultNow(),
    status: text('status').$type<SessionStatus>().notNull().default('active'),
  },
  (table) => [
    index('sessions_user_status_last_idx').on(table.userId, table.status, table.lastEventAt),
    index('sessions_user_project_last_idx').on(table.userId, table.projectId, table.lastEventAt),
  ]
);

export const captures = pgTable(
  'captures',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    source: text('source').$type<CaptureSource>().notNull(),
    eventType: text('event_type').$type<CaptureEventType>().notNull(),
    content: text('content').notNull(),
    filePath: text('file_path'),
    importance: integer('importance').notNull().default(50),
    dedupeKey: text('dedupe_key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('captures_dedupe_key_uidx').on(table.dedupeKey),
    index('captures_user_project_created_idx').on(table.userId, table.projectId, table.createdAt),
    index('captures_session_created_idx').on(table.sessionId, table.createdAt),
  ]
);

export const memoryEntries = pgTable(
  'memory_entries',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').references(() => sessions.id, { onDelete: 'set null' }),
    kind: text('kind').notNull().default('where_you_stopped'),
    text: text('text').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('memory_entries_user_session_kind_uidx').on(
      table.userId,
      table.sessionId,
      table.kind
    ),
    index('memory_entries_user_project_created_idx').on(
      table.userId,
      table.projectId,
      table.createdAt
    ),
  ]
);

