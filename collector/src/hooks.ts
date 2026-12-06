import fs from 'node:fs';
import path from 'node:path';
import type { CollectorState } from './config.js';
import {
  extractActionLines,
  filterAndNormalizeEvents,
  normalizeFilePath,
  type FilteredCaptureEvent,
  type RawCollectorEvent,
} from './filter.js';
import { collectNewGitCommits, detectRepoInfo, sanitizeGitRemoteUrl } from './git.js';
import { redactText } from './redact.js';

export const CLAUDE_HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PostToolUse',
  'Stop',
  'PreCompact',
  'SessionEnd',
] as const;

export type ClaudeHookEventName = (typeof CLAUDE_HOOK_EVENTS)[number];

const MARKER = 'agent-memory-collector';

interface ClaudeHookCommand {
  type: string;
  command: string;
  timeout?: number;
}

interface ClaudeHookMatcherGroup {
  matcher?: string;
  hooks?: ClaudeHookCommand[];
  [key: string]: unknown;
}

function isOurHookCommand(cmd?: ClaudeHookCommand): boolean {
  return Boolean(cmd && typeof cmd.command === 'string' && cmd.command.includes(MARKER));
}

function quoteCommandArg(val: string): string {
  return `"${val.replace(/"/g, '\\"')}"`;
}

export function buildHookCommand(cliScriptPath: string, hookEvent: ClaudeHookEventName): string {
  const timeoutArg = hookEvent === 'SessionEnd' ? ' --fast' : '';
  return `${quoteCommandArg(process.execPath)} ${quoteCommandArg(cliScriptPath)} hook ${hookEvent} --${MARKER}${timeoutArg}`;
}

export function installClaudeHooks(settingsPath: string, cliScriptPath: string): number {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  let settings: Record<string, unknown> = {};
  if (fs.existsSync(settingsPath)) {
    const raw = fs.readFileSync(settingsPath, 'utf8').trim();
    if (raw) {
      settings = JSON.parse(raw) as Record<string, unknown>;
    }
  }

  const hooksObj =
    settings.hooks && typeof settings.hooks === 'object' && !Array.isArray(settings.hooks)
      ? (settings.hooks as Record<string, unknown>)
      : {};

  for (const eventName of CLAUDE_HOOK_EVENTS) {
    const existingList = Array.isArray(hooksObj[eventName])
      ? (hooksObj[eventName] as ClaudeHookMatcherGroup[])
      : [];

    // Remove previous agent-memory-collector entries to stay idempotent on re-init
    const cleaned: ClaudeHookMatcherGroup[] = existingList
      .map((group) => ({
        ...group,
        hooks: Array.isArray(group.hooks) ? group.hooks.filter((h) => !isOurHookCommand(h)) : [],
      }))
      .filter((group) => (group.hooks?.length ?? 0) > 0);

    const matcher = eventName === 'PostToolUse' ? '*' : undefined;
    const timeout = eventName === 'SessionEnd' ? 1500 : 5000;
    const newGroup: ClaudeHookMatcherGroup = {
      ...(matcher !== undefined ? { matcher } : {}),
      hooks: [
        {
          type: 'command',
          command: buildHookCommand(cliScriptPath, eventName),
          timeout,
        },
      ],
    };

    cleaned.push(newGroup);
    hooksObj[eventName] = cleaned;
  }

  settings.hooks = hooksObj;
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  return countInstalledClaudeHooks(settingsPath);
}

export function uninstallClaudeHooks(settingsPath: string): number {
  if (!fs.existsSync(settingsPath)) return 0;
  let settings: Record<string, unknown>;
  try {
    settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
  } catch {
    return 0;
  }

  if (!settings.hooks || typeof settings.hooks !== 'object' || Array.isArray(settings.hooks)) {
    return 0;
  }

  const hooksObj = settings.hooks as Record<string, unknown>;
  for (const eventName of CLAUDE_HOOK_EVENTS) {
    const existingList = Array.isArray(hooksObj[eventName])
      ? (hooksObj[eventName] as ClaudeHookMatcherGroup[])
      : [];
    const remaining = existingList
      .map((group) => ({
        ...group,
        hooks: Array.isArray(group.hooks) ? group.hooks.filter((h) => !isOurHookCommand(h)) : [],
      }))
      .filter((group) => (group.hooks?.length ?? 0) > 0);

    if (remaining.length === 0) {
      delete hooksObj[eventName];
    } else {
      hooksObj[eventName] = remaining;
    }
  }

  if (Object.keys(hooksObj).length === 0) {
    delete settings.hooks;
  } else {
    settings.hooks = hooksObj;
  }

  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  return countInstalledClaudeHooks(settingsPath);
}

export function countInstalledClaudeHooks(settingsPath: string): number {
  if (!fs.existsSync(settingsPath)) return 0;
  try {
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as {
      hooks?: Record<string, ClaudeHookMatcherGroup[]>;
    };
    if (!settings.hooks || typeof settings.hooks !== 'object') return 0;
    let count = 0;
    for (const eventName of CLAUDE_HOOK_EVENTS) {
      const groups = settings.hooks[eventName];
      if (!Array.isArray(groups)) continue;
      if (groups.some((g) => Array.isArray(g.hooks) && g.hooks.some((h) => isOurHookCommand(h)))) {
        count += 1;
      }
    }
    return count;
  } catch {
    return 0;
  }
}

export interface ClaudeHookPayload {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  hook_event_name?: string;
  prompt?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: Record<string, unknown> | string;
  tool_use_id?: string;
  last_assistant_message?: string;
  reason?: string;
  stop_hook_active?: boolean;
  repo_url?: string;
}

function readTranscriptTail(
  transcriptPath: string,
  state: CollectorState
): { finalAssistantMessage?: string; actionNotes: string[]; errorLines: string[] } {
  const empty = { actionNotes: [] as string[], errorLines: [] as string[] };
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return empty;

  let stat: fs.Stats;
  try {
    stat = fs.statSync(transcriptPath);
  } catch {
    return empty;
  }

  const prevOffset = state.transcriptCursors[transcriptPath] ?? 0;
  const startOffset = stat.size >= prevOffset ? prevOffset : 0;
  if (stat.size === startOffset) return empty;

  let chunk = '';
  try {
    const fd = fs.openSync(transcriptPath, 'r');
    const len = stat.size - startOffset;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, startOffset);
    fs.closeSync(fd);
    chunk = buf.toString('utf8');
    state.transcriptCursors[transcriptPath] = stat.size;
  } catch {
    return empty;
  }

  let finalAssistantMessage: string | undefined;
  const actionNotes: string[] = [];
  const errorLines: string[] = [];

  for (const line of chunk.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry = JSON.parse(trimmed) as {
        type?: string;
        role?: string;
        message?: { role?: string; content?: unknown };
        content?: unknown;
      };
      const role = entry.message?.role ?? entry.role ?? (entry.type === 'assistant' ? 'assistant' : undefined);
      const rawContent = entry.message?.content ?? entry.content;
      const textParts: string[] = [];
      if (typeof rawContent === 'string') {
        textParts.push(rawContent);
      } else if (Array.isArray(rawContent)) {
        for (const item of rawContent) {
          if (item && typeof item === 'object' && 'text' in item && typeof item.text === 'string') {
            textParts.push(item.text);
          }
        }
      }
      const joined = redactText(textParts.join('\n').trim());
      if (!joined) continue;

      if (role === 'assistant') {
        finalAssistantMessage = joined.slice(0, 1200);
        for (const action of extractActionLines(joined)) {
          if (!actionNotes.includes(action)) actionNotes.push(action);
        }
      }
      if (/\b(error:|failed|exception|exit code [1-9])/i.test(joined) && role !== 'user') {
        const errLine = joined.split('\n').find((l) => /\b(error|failed|exception)/i.test(l));
        if (errLine) errorLines.push(errLine.trim().slice(0, 400));
      }
    } catch {
      // Defensive: tolerate partial or unexpected transcript JSONL lines
    }
  }

  return {
    finalAssistantMessage,
    actionNotes: actionNotes.slice(-5),
    errorLines: errorLines.slice(-3),
  };
}

function inferToolCommandStatus(
  toolResponse: Record<string, unknown> | string | undefined
): { status: 'pass' | 'fail'; detail?: string } {
  if (!toolResponse) return { status: 'pass' };
  if (typeof toolResponse === 'string') {
    const failed = /\b(error|failed|exit code\s*[1-9]|non-zero)\b/i.test(toolResponse);
    return { status: failed ? 'fail' : 'pass', detail: failed ? toolResponse.slice(0, 400) : undefined };
  }
  const exitCode =
    typeof toolResponse.exitCode === 'number'
      ? toolResponse.exitCode
      : typeof toolResponse.exit_code === 'number'
        ? toolResponse.exit_code
        : undefined;
  const interrupted = Boolean(toolResponse.interrupted);
  const stderr = typeof toolResponse.stderr === 'string' ? toolResponse.stderr : '';
  const stdout = typeof toolResponse.stdout === 'string' ? toolResponse.stdout : '';
  const isError =
    Boolean(toolResponse.is_error) ||
    Boolean(toolResponse.error) ||
    interrupted ||
    (exitCode !== undefined && exitCode !== 0);

  if (isError) {
    const detail = redactText((stderr || String(toolResponse.error ?? '') || stdout).trim()).slice(0, 400);
    return { status: 'fail', detail: detail || (exitCode !== undefined ? `exit code ${exitCode}` : undefined) };
  }
  return { status: 'pass' };
}

export function extractClaudeHookBatch(
  hookEvent: ClaudeHookEventName,
  payload: ClaudeHookPayload,
  state: CollectorState
): {
  sessionId: string;
  sessionEnded: boolean;
  repoRoot: string | null;
  project: { name: string; repoUrl: string | null; localPathHint: string | null };
  events: FilteredCaptureEvent[];
} {
  const cwd = payload.cwd || process.cwd();
  const repoInfo = detectRepoInfo(cwd);
  const repoUrl = sanitizeGitRemoteUrl(payload.repo_url ?? repoInfo?.repoUrl ?? null);
  const repoRoot = repoInfo?.repoRoot ?? null;
  const projectName = repoInfo?.name || path.basename(cwd) || 'unnamed-project';
  const sessionId = payload.session_id || `claude-${path.basename(cwd)}`;

  const rawEvents: RawCollectorEvent[] = [];
  const nowIso = new Date().toISOString();

  if (hookEvent === 'UserPromptSubmit' && payload.prompt) {
    rawEvents.push({
      source: 'claude_code',
      sessionId,
      eventType: 'prompt',
      content: payload.prompt,
      dedupeSeed: `claude:${sessionId}:prompt:${payload.prompt}`,
      createdAt: nowIso,
    });
    for (const actionLine of extractActionLines(payload.prompt)) {
      rawEvents.push({
        source: 'claude_code',
        sessionId,
        eventType: 'note',
        content: actionLine,
        dedupeSeed: `claude:${sessionId}:todo:${actionLine}`,
        createdAt: nowIso,
      });
    }
  } else if (hookEvent === 'PostToolUse' && payload.tool_name) {
    const toolName = payload.tool_name;
    const input = payload.tool_input ?? {};
    const filePathRaw =
      (typeof input.file_path === 'string' && input.file_path) ||
      (typeof input.path === 'string' && input.path) ||
      (typeof input.target_file === 'string' && input.target_file) ||
      undefined;

    const lowerTool = toolName.toLowerCase();
    if (['edit', 'write', 'multiedit', 'notebookedit'].includes(lowerTool) && filePathRaw) {
      const normalized = normalizeFilePath(
        repoRoot && path.isAbsolute(filePathRaw)
          ? path.relative(repoRoot, filePathRaw) || path.basename(filePathRaw)
          : filePathRaw
      );
      const countKey = `${sessionId}:${normalized}`;
      const nextCount = (state.sessionEditCounts[countKey] ?? 0) + 1;
      state.sessionEditCounts[countKey] = nextCount;
      rawEvents.push({
        source: 'claude_code',
        sessionId,
        toolName,
        eventType: 'file_edit',
        filePath: normalized,
        content:
          nextCount > 1
            ? `Edited ${normalized} (${nextCount} edits in session)`
            : `Edited ${normalized}`,
        createdAt: nowIso,
      });
    } else if (lowerTool === 'bash' || lowerTool === 'shell' || lowerTool === 'exec_command') {
      const command = typeof input.command === 'string' ? input.command : '';
      const outcome = inferToolCommandStatus(payload.tool_response);
      rawEvents.push({
        source: 'claude_code',
        sessionId,
        toolName,
        eventType: 'command',
        command,
        commandStatus: outcome.status,
        content: outcome.detail ? `${command} -> ${outcome.detail}` : command,
        dedupeSeed: `claude:${sessionId}:cmd:${payload.tool_use_id ?? `${command}:${outcome.status}:${nowIso}`}`,
        createdAt: nowIso,
      });
      if (outcome.status === 'fail' && outcome.detail) {
        rawEvents.push({
          source: 'claude_code',
          sessionId,
          eventType: 'error',
          content: `Command failed (${command}): ${outcome.detail}`,
          dedupeSeed: `claude:${sessionId}:err:${payload.tool_use_id ?? outcome.detail}`,
          createdAt: nowIso,
        });
      }
    } else {
      // Pass through filter so plain Read / LS / Glob / Grep tools are dropped cleanly
      rawEvents.push({
        source: 'claude_code',
        sessionId,
        toolName,
        content: JSON.stringify(input).slice(0, 500),
        filePath: filePathRaw,
        dedupeSeed: `claude:${sessionId}:tool:${payload.tool_use_id ?? `${toolName}:${nowIso}`}`,
        createdAt: nowIso,
      });
    }
  } else if (hookEvent === 'Stop' || hookEvent === 'PreCompact' || hookEvent === 'SessionEnd') {
    if (payload.last_assistant_message) {
      rawEvents.push({
        source: 'claude_code',
        sessionId,
        eventType: 'note',
        isFinalMessage: true,
        content: payload.last_assistant_message,
        dedupeSeed: `claude:${sessionId}:final:${hookEvent}:${payload.last_assistant_message.slice(0, 120)}`,
        createdAt: nowIso,
      });
      for (const action of extractActionLines(payload.last_assistant_message)) {
        rawEvents.push({
          source: 'claude_code',
          sessionId,
          eventType: 'note',
          content: action,
          dedupeSeed: `claude:${sessionId}:action:${action}`,
          createdAt: nowIso,
        });
      }
    }

    if (payload.transcript_path) {
      const tail = readTranscriptTail(payload.transcript_path, state);
      if (!payload.last_assistant_message && tail.finalAssistantMessage) {
        rawEvents.push({
          source: 'claude_code',
          sessionId,
          eventType: 'note',
          isFinalMessage: true,
          content: tail.finalAssistantMessage,
          dedupeSeed: `claude:${sessionId}:transcript-final:${tail.finalAssistantMessage.slice(0, 120)}`,
          createdAt: nowIso,
        });
      }
      for (const action of tail.actionNotes) {
        rawEvents.push({
          source: 'claude_code',
          sessionId,
          eventType: 'note',
          content: action,
          dedupeSeed: `claude:${sessionId}:transcript-action:${action}`,
          createdAt: nowIso,
        });
      }
      for (const errLine of tail.errorLines) {
        rawEvents.push({
          source: 'claude_code',
          sessionId,
          eventType: 'error',
          content: errLine,
          dedupeSeed: `claude:${sessionId}:transcript-err:${errLine}`,
          createdAt: nowIso,
        });
      }
    }

    if (repoRoot) {
      const gitRes = collectNewGitCommits(repoRoot, state.gitCursors[repoRoot]);
      if (gitRes.latestSha) {
        state.gitCursors[repoRoot] = gitRes.latestSha;
      }
      rawEvents.push(...gitRes.events);
    }

    if (hookEvent === 'SessionEnd') {
      rawEvents.push({
        source: 'claude_code',
        sessionId,
        eventType: 'session_end',
        content: payload.reason ? `Session ended (${payload.reason})` : 'Session ended',
        dedupeSeed: `claude:${sessionId}:session_end`,
        createdAt: nowIso,
      });
    }
  } else if (hookEvent === 'SessionStart') {
    // Capture recent git commit context once at session start
    if (repoRoot && !state.gitCursors[repoRoot]) {
      const gitRes = collectNewGitCommits(repoRoot, undefined, 3);
      if (gitRes.latestSha) {
        state.gitCursors[repoRoot] = gitRes.latestSha;
      }
      rawEvents.push(...gitRes.events);
    }
  }

  return {
    sessionId,
    sessionEnded: hookEvent === 'SessionEnd',
    repoRoot,
    project: {
      name: projectName,
      repoUrl,
      localPathHint: repoRoot ?? cwd,
    },
    events: filterAndNormalizeEvents(rawEvents),
  };
}
