import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  vector,
  pgTable,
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
  taskPrefix: text('task_prefix').default('AM'),
  repoIdentity: text('repo_identity'),
  repoUrl: text('repo_url'),
  defaultBranch: text('default_branch').default('main'),
  captureEnabled: boolean('capture_enabled').notNull().default(true),
  aiExtractorEnabled: boolean('ai_extractor_enabled').notNull().default(false),
  captureSubagents: boolean('capture_subagents').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const workflowStates = pgTable(
  'workflow_states',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    category: text('category').notNull(),
    position: integer('position').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('workflow_states_project_name_uidx').on(table.projectId, table.name),
  ]
);

export const tasks = pgTable(
  'tasks',
  {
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
    workflowStateId: text('workflow_state_id').references(() => workflowStates.id, {
      onDelete: 'set null',
    }),
    sequenceNumber: integer('sequence_number'),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    description: text('description'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('tasks_project_identifier_uidx').on(table.projectId, table.identifier),
  ]
);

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
 * Privacy-safe server-side MCP & pipeline diagnostics.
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

export const devices = pgTable('devices', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  name: text('name').notNull(),
  platform: text('platform').notNull().default('linux'),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const captureTokens = pgTable(
  'capture_tokens',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    connectionId: text('connection_id')
      .notNull()
      .references(() => agentConnections.connectionId, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    tokenLast4: text('token_last4').notNull(),
    scopes: jsonb('scopes').$type<string[]>().notNull().default(['capture:write', 'mcp:read']),
    deviceId: text('device_id').references(() => devices.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (table) => [uniqueIndex('capture_tokens_hash_uidx').on(table.tokenHash)]
);

export const deviceAuthCodes = pgTable(
  'device_auth_codes',
  {
    deviceCodeHash: text('device_code_hash').primaryKey(),
    userCode: text('user_code').notNull(),
    deviceName: text('device_name').notNull(),
    scopes: jsonb('scopes').$type<string[]>().notNull().default(['capture:write', 'mcp:read']),
    status: text('status').notNull().default('pending'),
    userId: text('user_id'),
    issuedTokenPlain: text('issued_token_plain'),
    connectionId: text('connection_id'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('device_auth_codes_user_code_uidx').on(table.userCode)]
);

export const projectSources = pgTable(
  'project_sources',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    repoIdentity: text('repo_identity').notNull(),
    remoteUrl: text('remote_url'),
    localPathHint: text('local_path_hint'),
    deviceId: text('device_id').references(() => devices.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('project_sources_user_repo_uidx').on(table.userId, table.repoIdentity),
  ]
);

export const sessions = pgTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    sourceTool: text('source_tool').notNull(),
    externalSessionId: text('external_session_id').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    lastEventAt: timestamp('last_event_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    endReason: text('end_reason'),
    parentSessionId: text('parent_session_id'),
    isSubagent: boolean('is_subagent').notNull().default(false),
    subagentType: text('subagent_type'),
    generation: integer('generation').notNull().default(0),
    deviceId: text('device_id').references(() => devices.id, { onDelete: 'set null' }),
  },
  (table) => [
    uniqueIndex('sessions_user_tool_ext_uidx').on(
      table.userId,
      table.sourceTool,
      table.externalSessionId
    ),
  ]
);

export const sessionEvents = pgTable(
  'session_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id').notNull(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(),
    seq: bigint('seq', { mode: 'number' }).notNull(),
    sourceTool: text('source_tool').notNull(),
    type: text('type').notNull(),
    modelName: text('model_name'),
    deviceId: text('device_id'),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    schemaVersion: integer('schema_version').notNull().default(1),
    idempotencyKey: text('idempotency_key').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('session_events_user_idemp_uidx').on(table.userId, table.idempotencyKey),
    uniqueIndex('session_events_project_seq_uidx').on(table.projectId, table.seq),
    index('session_events_session_id_idx').on(table.sessionId),
  ]
);

export const consumerOffsets = pgTable(
  'consumer_offsets',
  {
    consumer: text('consumer').notNull(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    lastSeq: bigint('last_seq', { mode: 'number' }).notNull().default(0),
    lastError: text('last_error'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.consumer, table.projectId] })]
);

export const taskActivity = pgTable(
  'task_activity',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    field: text('field').notNull(),
    oldValue: text('old_value'),
    newValue: text('new_value'),
    actorType: text('actor_type').notNull(),
    actorName: text('actor_name').notNull(),
    sourceTool: text('source_tool').notNull(),
    sourceEventId: uuid('source_event_id').references(() => sessionEvents.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('task_activity_task_field_event_uidx').on(
      table.taskId,
      table.field,
      table.sourceEventId
    ),
  ]
);

export const taskLinks = pgTable(
  'task_links',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    linkType: text('link_type').notNull(),
    targetRef: text('target_ref').notNull(),
    relation: text('relation').notNull(),
    sourceEventId: uuid('source_event_id').references(() => sessionEvents.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('task_links_task_type_ref_uidx').on(
      table.taskId,
      table.linkType,
      table.targetRef
    ),
  ]
);

export const taskDependencies = pgTable(
  'task_dependencies',
  {
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    blockedByTaskId: text('blocked_by_task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.taskId, table.blockedByTaskId] })]
);

export const memories = pgTable(
  'memories',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    text: text('text').notNull(),
    normalizedText: text('normalized_text').notNull(),
    version: integer('version').notNull().default(1),
    parentMemoryId: text('parent_memory_id'),
    rootMemoryId: text('root_memory_id').notNull(),
    isLatest: boolean('is_latest').notNull().default(true),
    isStatic: boolean('is_static').notNull().default(false),
    isForgotten: boolean('is_forgotten').notNull().default(false),
    forgetAfter: timestamp('forget_after', { withTimezone: true }),
    forgetReason: text('forget_reason'),
    relation: text('relation'),
    updatesMemoryId: text('updates_memory_id'),
    nextVersionId: text('next_version_id'),
    sourceCount: integer('source_count').notNull().default(1),
    needsReview: boolean('needs_review').notNull().default(false),
    embedding: vector('embedding', { dimensions: 384 }),
    embeddingModel: text('embedding_model'),
    lastEventSeq: bigint('last_event_seq', { mode: 'number' }).notNull().default(0),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('memories_project_latest_idx').on(table.projectId, table.isLatest, table.isForgotten),
    index('memories_root_version_idx').on(table.rootMemoryId, table.version),
  ]
);

export const memorySources = pgTable(
  'memory_sources',
  {
    memoryId: text('memory_id')
      .notNull()
      .references(() => memories.id, { onDelete: 'cascade' }),
    eventId: uuid('event_id')
      .notNull()
      .references(() => sessionEvents.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.memoryId, table.eventId] })]
);

export const documents = pgTable('documents', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  projectId: text('project_id')
    .notNull()
    .references(() => projects.id, { onDelete: 'cascade' }),
  sessionId: text('session_id'),
  title: text('title').notNull(),
  sourceTool: text('source_tool').notNull(),
  contentHash: text('content_hash').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const chunks = pgTable('chunks', {
  id: text('id').primaryKey(),
  documentId: text('document_id')
    .notNull()
    .references(() => documents.id, { onDelete: 'cascade' }),
  projectId: text('project_id')
    .notNull()
    .references(() => projects.id, { onDelete: 'cascade' }),
  chunkIndex: integer('chunk_index').notNull(),
  content: text('content').notNull(),
  embedding: vector('embedding', { dimensions: 384 }),
  embeddingModel: text('embedding_model'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const sessionSummaries = pgTable(
  'session_summaries',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(),
    summary: text('summary').notNull(),
    lastEventSeq: bigint('last_event_seq', { mode: 'number' }).notNull().default(0),
    parallelSessions: jsonb('parallel_sessions').$type<string[]>().notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('session_summaries_project_session_uidx').on(table.projectId, table.sessionId),
  ]
);

export const profiles = pgTable('profiles', {
  projectId: text('project_id')
    .primaryKey()
    .references(() => projects.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull(),
  static: jsonb('static').$type<string[]>().notNull().default([]),
  dynamic: jsonb('dynamic').$type<string[]>().notNull().default([]),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const redactionAudit = pgTable('redaction_audit', {
  id: serial('id').primaryKey(),
  userId: text('user_id').notNull(),
  projectId: text('project_id')
    .notNull()
    .references(() => projects.id, { onDelete: 'cascade' }),
  sourceTool: text('source_tool').notNull(),
  redactionType: text('redaction_type').notNull(),
  count: integer('count').notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
});

export const usageCounters = pgTable(
  'usage_counters',
  {
    userId: text('user_id').notNull(),
    usageDate: text('usage_date').notNull(),
    eventsCount: integer('events_count').notNull().default(0),
    bytesCount: bigint('bytes_count', { mode: 'number' }).notNull().default(0),
    searchesCount: integer('searches_count').notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.usageDate] })]
);
