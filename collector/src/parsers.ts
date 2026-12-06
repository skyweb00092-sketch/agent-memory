import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { buildLineIdempotencyKey } from './cursor';
import { computeLocalEmbedding, LOCAL_EMBEDDING_MODEL } from './embed';
import { loadIgnorePatterns, shouldIgnorePath } from './ignore';
import { redactText } from './redact';

export interface ParsedLineBatch {
  events: Array<Record<string, unknown>>;
  parsedLines: number;
  errorLines: number;
  droppedPrivate: number;
  parseErrorRate: number;
}

const NOISE_TOOLS = new Set([
  'view_file',
  'read_file',
  'list_dir',
  'find_by_name',
  'grep_search',
  'Read',
  'Glob',
  'Grep',
  'LS',
  'read',
  'glob',
  'grep',
]);

export function detectGitMetadata(cwd: string): {
  projectName: string;
  repoUrl: string | null;
  defaultBranch: string;
  localPathHint: string;
} {
  let root = cwd;
  let repoUrl: string | null = null;
  let defaultBranch = 'main';
  try {
    root = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    root = cwd;
  }

  try {
    repoUrl = execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || null;
  } catch {
    repoUrl = null;
  }

  try {
    const ref = execFileSync('git', ['symbolic-ref', 'refs/remotes/origin/HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (ref) {
      defaultBranch = ref.split('/').pop() || 'main';
    }
  } catch {
    defaultBranch = 'main';
  }

  return {
    projectName: path.basename(root) || 'workspace',
    repoUrl,
    defaultBranch,
    localPathHint: root,
  };
}

export function sanitizePayloadObject(
  input: Record<string, unknown>,
  ignorePatterns: string[]
): { sanitized: Record<string, unknown>; allPrivate: boolean; ignoredFile: boolean } {
  const out: Record<string, unknown> = {};
  let sawAllPrivate = false;
  let sawOtherContent = false;
  let ignoredFile = false;

  for (const [k, v] of Object.entries(input)) {
    if (k === 'file' && typeof v === 'string' && shouldIgnorePath(v, ignorePatterns)) {
      ignoredFile = true;
    }
    if (typeof v === 'string') {
      const res = redactText(v);
      out[k] = res.text;
      if (k === 'content' || k === 'message' || k === 'text' || k === 'prompt') {
        if (res.allPrivate) sawAllPrivate = true;
        else if (v.trim().length > 0) sawOtherContent = true;
      }
    } else if (Array.isArray(v)) {
      out[k] = v.map((item) => (typeof item === 'string' ? redactText(item).text : item));
    } else if (v && typeof v === 'object') {
      const nested = sanitizePayloadObject(v as Record<string, unknown>, ignorePatterns);
      out[k] = nested.sanitized;
      if (nested.ignoredFile) ignoredFile = true;
    } else {
      out[k] = v;
    }
  }

  if (ignoredFile) {
    delete out.content;
    delete out.diff;
    delete out.patch;
  }

  return {
    sanitized: out,
    allPrivate: sawAllPrivate && !sawOtherContent,
    ignoredFile,
  };
}

function attachEmbeddingIfRelevant(ev: Record<string, unknown>): void {
  const type = String(ev.type ?? '');
  if (!['prompt', 'assistant_final', 'commit', 'error'].includes(type)) return;
  const payload = (ev.payload ?? {}) as Record<string, unknown>;
  const text = String(payload.message ?? payload.content ?? '').trim();
  if (text.length < 6) return;
  payload.embedding = computeLocalEmbedding(text);
  payload.embeddingModel = LOCAL_EMBEDDING_MODEL;
  ev.payload = payload;
}

export function parseJsonlLinesToEvents(input: {
  lines: string[];
  defaultSourceTool: string;
  defaultSessionId: string;
  generation: number;
  offsetStart: number;
  repoRoot?: string;
}): ParsedLineBatch {
  const ignorePatterns = input.repoRoot ? loadIgnorePatterns(input.repoRoot) : [];
  const events: Array<Record<string, unknown>> = [];
  let parsedLines = 0;
  let errorLines = 0;
  let droppedPrivate = 0;

  input.lines.forEach((rawLine, lineIdx) => {
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(rawLine) as Record<string, unknown>;
      parsedLines += 1;
    } catch {
      errorLines += 1;
      return;
    }

    const sourceTool = String(rec.sourceTool ?? rec.source_tool ?? input.defaultSourceTool);
    const sessionId = String(
      rec.sessionId ?? rec.session_id ?? rec.conversationId ?? input.defaultSessionId
    );
    const idempotencyKey =
      typeof rec.idempotencyKey === 'string' && rec.idempotencyKey
        ? rec.idempotencyKey
        : typeof rec.idempotency_key === 'string' && rec.idempotency_key
          ? rec.idempotency_key
          : buildLineIdempotencyKey(
              sourceTool,
              sessionId,
              input.generation,
              input.offsetStart,
              lineIdx
            );

    // 1. Codex rollout JSONL shapes (session_meta, response_item, event_msg)
    if (
      rec.type === 'session_meta' ||
      rec.type === 'response_item' ||
      rec.type === 'event_msg' ||
      (rec.type === undefined && (rec.item || rec.msg || rec.role))
    ) {
      const payloadObj =
        rec.payload && typeof rec.payload === 'object'
          ? (rec.payload as Record<string, unknown>)
          : undefined;
      if (rec.type === 'session_meta') {
        const metaId = String(payloadObj?.id ?? rec.session_id ?? sessionId);
        events.push({
          sourceTool: 'codex',
          sessionId: metaId,
          type: 'session_start',
          generation: input.generation,
          idempotencyKey,
          occurredAt: rec.timestamp ?? new Date().toISOString(),
          payload: { cwd: payloadObj?.cwd },
        });
        return;
      }

      const rawContent = String(
        payloadObj?.message ??
          payloadObj?.text ??
          (Array.isArray(payloadObj?.content)
            ? payloadObj.content
                .map((c) => String((c as { text?: string })?.text ?? ''))
                .join('\n')
            : payloadObj?.content) ??
          (rec.item as { content?: string })?.content ??
          (rec.msg as { text?: string })?.text ??
          rec.content ??
          ''
      );
      const role = String(
        payloadObj?.role ?? rec.role ?? (rec.item as { role?: string })?.role ?? ''
      );
      const itemType = String(payloadObj?.type ?? '');

      if (itemType === 'function_call' && payloadObj?.name) {
        const toolName = String(payloadObj.name);
        if (NOISE_TOOLS.has(toolName)) return;
        const { sanitized, allPrivate } = sanitizePayloadObject(
          { toolName, arguments: payloadObj.arguments },
          ignorePatterns
        );
        if (allPrivate) {
          droppedPrivate += 1;
          return;
        }
        events.push({
          sourceTool: 'codex',
          sessionId,
          type: toolName.includes('shell') ? 'command' : 'tool_call',
          generation: input.generation,
          idempotencyKey,
          occurredAt: rec.timestamp ?? new Date().toISOString(),
          payload: sanitized,
        });
        return;
      }

      if (rawContent.trim()) {
        const { sanitized, allPrivate } = sanitizePayloadObject(
          { content: rawContent },
          ignorePatterns
        );
        if (allPrivate) {
          droppedPrivate += 1;
          return;
        }
        const ev: Record<string, unknown> = {
          sourceTool: 'codex',
          sessionId,
          type:
            role === 'user' || itemType === 'user_message'
              ? 'prompt'
              : itemType === 'turn_aborted'
                ? 'error'
                : 'assistant_final',
          generation: input.generation,
          idempotencyKey,
          occurredAt: rec.timestamp ?? new Date().toISOString(),
          payload: sanitized,
        };
        attachEmbeddingIfRelevant(ev);
        events.push(ev);
      }
      return;
    }

    // 2. Antigravity stream-json or transcript shapes (check before generic rec.type)
    if (
      rec.kind === 'step_update' ||
      rec.kind === 'init' ||
      rec.kind === 'result' ||
      rec.type === 'step_update' ||
      rec.step ||
      rec.toolName
    ) {
      const toolName = String(rec.toolName ?? rec.tool ?? '');
      if (NOISE_TOOLS.has(toolName)) {
        return;
      }
      const kindStr = String(rec.kind ?? rec.type ?? '');
      const evType =
        kindStr === 'init'
          ? 'session_start'
          : kindStr === 'result'
            ? 'assistant_final'
            : toolName.includes('write') || toolName.includes('replace')
              ? 'file_edit'
              : toolName === 'run_command'
                ? 'command'
                : toolName === 'invoke_subagent'
                  ? 'subagent_start'
                  : 'tool_call';

      const { sanitized, allPrivate } = sanitizePayloadObject(
        {
          toolName: toolName || undefined,
          file: rec.file ?? rec.targetFile ?? rec.path,
          command: rec.command ?? rec.CommandLine,
          content: rec.content ?? rec.message ?? rec.summary,
          subagentInfo: rec.subagent_info,
        },
        ignorePatterns
      );
      if (allPrivate) {
        droppedPrivate += 1;
        return;
      }
      const ev: Record<string, unknown> = {
        sourceTool,
        sessionId,
        type: evType,
        modelName: rec.modelName ?? rec.model_name ?? null,
        generation: input.generation,
        idempotencyKey,
        occurredAt: rec.timestamp ?? rec.occurredAt ?? new Date().toISOString(),
        payload: sanitized,
      };
      attachEmbeddingIfRelevant(ev);
      events.push(ev);
      return;
    }

    // 3. Direct/fixture schema events (including schema_version=0 legacy fixtures)
    if (rec.type || rec.event_type) {
      const rawPayload =
        rec.payload && typeof rec.payload === 'object'
          ? { ...(rec.payload as Record<string, unknown>) }
          : {};
      for (const f of ['content', 'file', 'command', 'exitCode', 'message', 'branch', 'commitSha', 'taskId', 'identifier', 'state', 'title', 'action', 'reason', 'parentSessionId', 'isSubagent', 'subagentType', 'memoryKind']) {
        if (rec[f] !== undefined && rawPayload[f] === undefined) {
          rawPayload[f] = rec[f];
        }
      }

      const { sanitized, allPrivate } = sanitizePayloadObject(rawPayload, ignorePatterns);
      if (allPrivate) {
        droppedPrivate += 1;
        return;
      }

      const ev: Record<string, unknown> = {
        ...rec,
        sourceTool,
        sessionId,
        generation: input.generation,
        idempotencyKey,
        payload: sanitized,
      };
      attachEmbeddingIfRelevant(ev);
      events.push(ev);
      return;
    }
  });

  const total = parsedLines + errorLines;
  const parseErrorRate = total > 0 ? errorLines / total : 0;

  return {
    events,
    parsedLines,
    errorLines,
    droppedPrivate,
    parseErrorRate,
  };
}

export function extractSubagentsFromStreamJson(lines: string[]): Array<{
  conversationId: string;
  typeName?: string;
  role?: string;
  logUri?: string;
}> {
  const found = new Map<
    string,
    { conversationId: string; typeName?: string; role?: string; logUri?: string }
  >();

  for (const line of lines) {
    try {
      const obj = JSON.parse(line) as {
        subagent_info?: {
          subagents?: Array<{
            conversation_id?: string;
            type_name?: string;
            role?: string;
            log_uri?: string;
          }>;
        };
      };
      const subs = obj.subagent_info?.subagents;
      if (!Array.isArray(subs)) continue;
      for (const s of subs) {
        if (s.conversation_id) {
          found.set(s.conversation_id, {
            conversationId: s.conversation_id,
            typeName: s.type_name,
            role: s.role,
            logUri: s.log_uri,
          });
        }
      }
    } catch {
      // Skip malformed line
    }
  }

  return Array.from(found.values());
}

export function resolveChildTranscriptPath(
  conversationId: string,
  logUri?: string
): string | null {
  if (logUri) {
    const clean = logUri.replace(/^file:\/\//, '').replace(/^devbox:\/\//, '');
    if (fs.existsSync(clean)) return clean;
  }
  const home = process.env.HOME || '/root';
  const candidates = [
    path.join(home, '.gemini', 'antigravity-cli', 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl'),
    path.join(home, '.gemini', 'jetski', 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}
