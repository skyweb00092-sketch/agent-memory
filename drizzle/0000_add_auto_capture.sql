CREATE TABLE IF NOT EXISTS "projects" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL,
  "name" text NOT NULL,
  "summary" text NOT NULL,
  "repo_url" text,
  "local_path_hint" text,
  "last_confirmed_checkpoint" jsonb,
  "next_checkpoint_seq" integer DEFAULT 1 NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "repo_url" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "local_path_hint" text;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "projects_user_repo_idx" ON "projects" ("user_id", "repo_url");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "tasks" (
  "id" text PRIMARY KEY NOT NULL,
  "project_id" text NOT NULL REFERENCES "projects"("id") ON DELETE cascade,
  "user_id" text NOT NULL,
  "identifier" text NOT NULL,
  "title" text NOT NULL,
  "status" text DEFAULT 'todo' NOT NULL,
  "priority" text DEFAULT 'medium' NOT NULL,
  "context_notes" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "unfinished_notes" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "approval_status" text DEFAULT 'user_approved' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "context_updates" (
  "id" serial PRIMARY KEY NOT NULL,
  "update_id" text NOT NULL,
  "user_id" text NOT NULL,
  "project_id" text NOT NULL REFERENCES "projects"("id") ON DELETE cascade,
  "task_id" text REFERENCES "tasks"("id") ON DELETE set null,
  "kind" text NOT NULL,
  "summary" text NOT NULL,
  "details" text,
  "unfinished_notes" text,
  "suggested_task_status" text,
  "outcome" text DEFAULT 'committed' NOT NULL,
  "checkpoint_id" text NOT NULL,
  "sequence" integer NOT NULL,
  "saved_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "context_updates_user_update_uidx" ON "context_updates" ("user_id", "update_id");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "agent_connections" (
  "connection_id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL,
  "agent_name" text NOT NULL,
  "token_hash" text NOT NULL,
  "status" text DEFAULT 'active' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "revoked_at" timestamp with time zone
);--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "diagnostic_logs" (
  "request_id" text PRIMARY KEY NOT NULL,
  "timestamp" timestamp with time zone DEFAULT now() NOT NULL,
  "operation" text NOT NULL,
  "connection_id" text NOT NULL,
  "status" text NOT NULL,
  "duration_ms" integer NOT NULL,
  "retention_note" text DEFAULT 'mvp-14d-routine-60d-reported' NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "diagnostic_logs_conn_op_ts_idx" ON "diagnostic_logs" ("connection_id", "operation", "timestamp" DESC);--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "sessions" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL,
  "project_id" text NOT NULL REFERENCES "projects"("id") ON DELETE cascade,
  "source" text NOT NULL,
  "started_at" timestamp with time zone DEFAULT now() NOT NULL,
  "ended_at" timestamp with time zone,
  "last_event_at" timestamp with time zone DEFAULT now() NOT NULL,
  "status" text DEFAULT 'active' NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sessions_user_status_last_idx" ON "sessions" ("user_id", "status", "last_event_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sessions_user_project_last_idx" ON "sessions" ("user_id", "project_id", "last_event_at" DESC);--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "captures" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL,
  "project_id" text NOT NULL REFERENCES "projects"("id") ON DELETE cascade,
  "session_id" text NOT NULL REFERENCES "sessions"("id") ON DELETE cascade,
  "source" text NOT NULL,
  "event_type" text NOT NULL,
  "content" text NOT NULL,
  "file_path" text,
  "importance" integer DEFAULT 50 NOT NULL,
  "dedupe_key" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "captures_dedupe_key_uidx" ON "captures" ("dedupe_key");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "captures_user_project_created_idx" ON "captures" ("user_id", "project_id", "created_at" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "captures_session_created_idx" ON "captures" ("session_id", "created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "captures_content_fts_idx" ON "captures" USING gin (to_tsvector('english', coalesce("content", '') || ' ' || coalesce("file_path", '')));--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "memory_entries" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL,
  "project_id" text NOT NULL REFERENCES "projects"("id") ON DELETE cascade,
  "session_id" text REFERENCES "sessions"("id") ON DELETE set null,
  "kind" text DEFAULT 'where_you_stopped' NOT NULL,
  "text" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "memory_entries_user_session_kind_uidx" ON "memory_entries" ("user_id", "session_id", "kind");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "memory_entries_user_project_created_idx" ON "memory_entries" ("user_id", "project_id", "created_at" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "memory_entries_text_fts_idx" ON "memory_entries" USING gin (to_tsvector('english', coalesce("text", '')));