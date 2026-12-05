import {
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

export const projects = pgTable('projects', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  name: text('name').notNull(),
  summary: text('summary').notNull(),
  lastConfirmedCheckpoint: jsonb('last_confirmed_checkpoint').$type<ConfirmedCheckpointData | null>(),
  nextCheckpointSeq: integer('next_checkpoint_seq').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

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
export const diagnosticLogs = pgTable('diagnostic_logs', {
  requestId: text('request_id').primaryKey(),
  timestamp: timestamp('timestamp', { withTimezone: true }).notNull().defaultNow(),
  operation: text('operation').notNull(),
  connectionId: text('connection_id').notNull(),
  status: text('status').notNull(),
  durationMs: integer('duration_ms').notNull(),
  retentionNote: text('retention_note').notNull().default('mvp-14d-routine-60d-reported'),
});
