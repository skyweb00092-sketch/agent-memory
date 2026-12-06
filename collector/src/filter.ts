import { createHash } from 'node:crypto';
import { redactText } from './redact.js';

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

export interface RawCollectorEvent {
  source: CaptureSource;
  sessionId: string;
  toolName?: string;
  eventType?: CaptureEventType;
  command?: string;
  commandStatus?: 'pass' | 'fail';
  content: string;
  filePath?: string | null;
  isFinalMessage?: boolean;
  importance?: number;
  dedupeSeed?: string;
  createdAt?: string;
}

export interface FilteredCaptureEvent {
  eventType: CaptureEventType;
  content: string;
  filePath?: string | null;
  importance: number;
  dedupeKey: string;
  createdAt: string;
}

const READ_LIST_SEARCH_TOOLS = new Set([
  'read',
  'view',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'ls',
  'list_dir',
  'glob',
  'find_by_name',
  'grep',
  'grep_search',
  'ripgrep',
  'search',
  'websearch',
  'webfetch',
  'find_files',
]);

const EDIT_TOOLS = new Set([
  'edit',
  'write',
  'multiedit',
  'notebookedit',
  'apply_patch',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'str_replace_editor',
]);

const COMMAND_TOOLS = new Set(['bash', 'shell', 'exec_command', 'run_command', 'terminal']);

function sha256Short(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 32);
}

export function truncatePrompt(text: string): string {
  const redacted = redactText(text.trim());
  if (redacted.length <= 500) return redacted;
  return redactText(redacted.slice(0, 497) + '...');
}

export function isNoiseToolOrCommand(toolName?: string, command?: string, commandStatus?: 'pass' | 'fail'): boolean {
  const normalizedTool = (toolName ?? '').trim().toLowerCase();
  if (normalizedTool && READ_LIST_SEARCH_TOOLS.has(normalizedTool)) {
    return true;
  }

  if (normalizedTool && COMMAND_TOOLS.has(normalizedTool) && command && commandStatus !== 'fail') {
    const trimmed = command.trim();
    // Drop pure read/list/search shell commands (unless piped or chained with mutating commands)
    if (
      !/[;&|><]/.test(trimmed) &&
      /^(?:cat|head|tail|less|more|ls|ll|la|tree|pwd|find|rg|grep|ag|ack|wc|stat|file|which|git\s+(?:status|log|diff|show|branch))\b/.test(
        trimmed
      )
    ) {
      return true;
    }
  }

  return false;
}

export function extractActionLines(text: string): string[] {
  const lines = redactText(text).split(/\r?\n/);
  const kept: string[] = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/(?:\bTODO\b|\bFIXME\b|\bnext\s+step\b|\bblocked\b|\bblocker\b)/i.test(line)) {
      kept.push(line.slice(0, 350));
    }
  }
  return kept;
}

export function normalizeFilePath(filePath: string): string {
  return redactText(filePath.trim().replace(/\\/g, '/'));
}

export function filterAndNormalizeEvents(rawEvents: RawCollectorEvent[]): FilteredCaptureEvent[] {
  const mergedFileEdits = new Map<
    string,
    { event: FilteredCaptureEvent; editCount: number; filePath: string; source: CaptureSource; sessionId: string }
  >();
  const orderedOutput: Array<{ type: 'direct'; event: FilteredCaptureEvent } | { type: 'editRef'; mapKey: string }> =
    [];
  const seenDedupe = new Set<string>();

  for (let i = 0; i < rawEvents.length; i++) {
    const raw = rawEvents[i];
    const nowIso = raw.createdAt ?? new Date().toISOString();
    const normalizedTool = (raw.toolName ?? '').trim().toLowerCase();

    if (!raw.eventType && isNoiseToolOrCommand(raw.toolName, raw.command, raw.commandStatus)) {
      continue;
    }
    if (raw.eventType === 'tool_use' && isNoiseToolOrCommand(raw.toolName, raw.command, raw.commandStatus)) {
      continue;
    }

    let eventType: CaptureEventType | undefined = raw.eventType;
    if (!eventType) {
      if (normalizedTool && EDIT_TOOLS.has(normalizedTool)) {
        eventType = 'file_edit';
      } else if (normalizedTool && COMMAND_TOOLS.has(normalizedTool)) {
        eventType = 'command';
      } else if (raw.isFinalMessage) {
        eventType = 'note';
      } else {
        eventType = 'tool_use';
      }
    }

    let content = redactText(raw.content ?? '').trim();
    let filePath = raw.filePath ? normalizeFilePath(raw.filePath) : null;
    let importance = raw.importance ?? 50;

    if (eventType === 'prompt') {
      content = truncatePrompt(content);
      if (!content) continue;
      importance = raw.importance ?? 75;
    } else if (eventType === 'file_edit') {
      if (!filePath && !content) continue;
      const targetPath = filePath || content;
      filePath = targetPath;
      importance = raw.importance ?? 80;
      const mapKey = `${raw.source}:${raw.sessionId}:${targetPath}`;
      const existing = mergedFileEdits.get(mapKey);
      const dedupeKey = `file_edit:${sha256Short(mapKey)}`;

      if (existing) {
        existing.editCount += 1;
        existing.event.content = redactText(
          `Edited ${targetPath} (${existing.editCount} edits in session)`
        );
        existing.event.createdAt = nowIso;
        existing.event.importance = Math.max(existing.event.importance, importance);
      } else {
        const ev: FilteredCaptureEvent = {
          eventType: 'file_edit',
          content: content || `Edited ${targetPath}`,
          filePath: targetPath,
          importance,
          dedupeKey,
          createdAt: nowIso,
        };
        mergedFileEdits.set(mapKey, {
          event: ev,
          editCount: 1,
          filePath: targetPath,
          source: raw.source,
          sessionId: raw.sessionId,
        });
        orderedOutput.push({ type: 'editRef', mapKey });
      }
      continue;
    } else if (eventType === 'command') {
      const cmdText = raw.command ? redactText(raw.command.trim()) : content;
      if (!cmdText) continue;
      if (isNoiseToolOrCommand('bash', raw.command ?? cmdText, raw.commandStatus)) {
        continue;
      }
      const statusLabel = raw.commandStatus === 'fail' ? 'failed' : raw.commandStatus === 'pass' ? 'passed' : undefined;
      content = statusLabel && !/\b(passed|failed)\b/i.test(cmdText)
        ? `Command (${statusLabel}): ${cmdText}`
        : cmdText;
      content = content.slice(0, 1200);
      importance = raw.importance ?? (raw.commandStatus === 'fail' ? 90 : 60);
    } else if (eventType === 'error') {
      if (!content) continue;
      content = content.slice(0, 1500);
      importance = raw.importance ?? 95;
    } else if (eventType === 'commit') {
      if (!content) continue;
      content = content.slice(0, 800);
      importance = raw.importance ?? 70;
    } else if (eventType === 'note') {
      if (!content) continue;
      const actionLines = extractActionLines(content);
      if (raw.isFinalMessage) {
        content = content.slice(0, 1200);
      } else if (actionLines.length > 0 && content.length > 400) {
        content = actionLines.join(' | ').slice(0, 800);
      } else {
        content = content.slice(0, 1200);
      }
      importance = raw.importance ?? 85;
    } else if (eventType === 'session_end') {
      content = content || 'Session ended';
      importance = raw.importance ?? 40;
    }

    const dedupeSeed =
      raw.dedupeSeed ?? `${raw.source}:${raw.sessionId}:${eventType}:${filePath ?? ''}:${content}`;
    const dedupeKey = `${eventType}:${sha256Short(dedupeSeed)}`;
    if (seenDedupe.has(dedupeKey)) {
      continue;
    }
    seenDedupe.add(dedupeKey);

    orderedOutput.push({
      type: 'direct',
      event: {
        eventType,
        content: redactText(content),
        ...(filePath ? { filePath } : {}),
        importance,
        dedupeKey,
        createdAt: nowIso,
      },
    });
  }

  return orderedOutput.map((item) =>
    item.type === 'direct' ? item.event : mergedFileEdits.get(item.mapKey)!.event
  );
}
