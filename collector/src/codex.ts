import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CollectorState, QueuedCaptureBatch } from './config.js';
import {
  extractActionLines,
  filterAndNormalizeEvents,
  type RawCollectorEvent,
} from './filter.js';
import { collectNewGitCommits, detectRepoInfo, sanitizeGitRemoteUrl } from './git.js';
import { redactText } from './redact.js';

const IDLE_MS = 15 * 60 * 1000;

function collectJsonlFiles(dir: string): string[] {
  if (!dir || !fs.existsSync(dir)) return [];
  const results: string[] = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectJsonlFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      results.push(full);
    }
  }
  return results.sort();
}

function extractTextContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      if (typeof item === 'string') {
        parts.push(item);
      } else if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        if (typeof obj.text === 'string') parts.push(obj.text);
        else if (typeof obj.output === 'string') parts.push(obj.output);
      }
    }
    return parts.join('\n');
  }
  return '';
}

function extractPatchedFilesFromApplyPatch(inputStr: string): string[] {
  const files: string[] = [];
  for (const m of inputStr.matchAll(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/gm)) {
    const f = m[1]?.trim();
    if (f && !files.includes(f)) files.push(f);
  }
  return files;
}

export function scanCodexSessions(
  sessionsDir: string,
  state: CollectorState,
  now: Date = new Date()
): QueuedCaptureBatch[] {
  const dirsToScan = [sessionsDir];
  const archivedDir = path.join(path.dirname(sessionsDir), 'archived_sessions');
  if (fs.existsSync(archivedDir) && archivedDir !== sessionsDir) {
    dirsToScan.push(archivedDir);
  }

  const files = dirsToScan.flatMap((d) => collectJsonlFiles(d));
  const batches: QueuedCaptureBatch[] = [];

  for (const filePath of files) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      continue;
    }

    const cursor = state.codexCursors[filePath] ?? {
      offset: 0,
      mtimeMs: 0,
    };
    const startOffset = stat.size >= cursor.offset ? cursor.offset : 0;
    const isIdle = now.getTime() - stat.mtimeMs >= IDLE_MS;

    if (stat.size === startOffset && !isIdle) {
      continue;
    }

    let rawChunk = '';
    if (stat.size > startOffset) {
      try {
        const fd = fs.openSync(filePath, 'r');
        const len = stat.size - startOffset;
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, startOffset);
        fs.closeSync(fd);
        rawChunk = buf.toString('utf8');
      } catch {
        continue;
      }
    }

    // Only advance past complete lines ending with newline (or EOF if file is idle)
    let consumedBytes = startOffset;
    let linesToParse: string[] = [];
    if (rawChunk) {
      const lastNewline = rawChunk.lastIndexOf('\n');
      if (lastNewline !== -1) {
        const completeText = rawChunk.slice(0, lastNewline + 1);
        consumedBytes = startOffset + Buffer.byteLength(completeText, 'utf8');
        linesToParse = completeText.split('\n');
      } else if (isIdle) {
        consumedBytes = stat.size;
        linesToParse = [rawChunk];
      }
    }

    let sessionId = cursor.sessionId || path.basename(filePath, '.jsonl');
    let sessionCwd = cursor.cwd || os.homedir();
    const rawEvents: RawCollectorEvent[] = [];
    let sawExplicitEnd = false;

    for (const rawLine of linesToParse) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;

      let record: Record<string, unknown>;
      try {
        record = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        // Defensive: skip corrupted / incomplete JSONL line without aborting sync
        continue;
      }

      const timestamp =
        typeof record.timestamp === 'string' ? record.timestamp : new Date(stat.mtimeMs).toISOString();
      const recType = typeof record.type === 'string' ? record.type : '';
      const payload =
        record.payload && typeof record.payload === 'object'
          ? (record.payload as Record<string, unknown>)
          : record;

      if (recType === 'session_meta' || payload.cwd || payload.session_id) {
        if (typeof payload.id === 'string') sessionId = payload.id;
        if (typeof payload.session_id === 'string') sessionId = payload.session_id;
        if (typeof payload.cwd === 'string') sessionCwd = payload.cwd;
        continue;
      }

      const payloadType = typeof payload.type === 'string' ? payload.type : recType;
      const role = typeof payload.role === 'string' ? payload.role : undefined;

      if (
        (payloadType === 'message' || recType === 'message' || role === 'user' || role === 'assistant') &&
        (role === 'user' || role === 'assistant' || payloadType === 'user_message' || payloadType === 'agent_message')
      ) {
        const text = redactText(
          extractTextContent(payload.content ?? payload.message ?? payload.text).trim()
        );
        if (!text) continue;
        if (role === 'user' || payloadType === 'user_message') {
          rawEvents.push({
            source: 'codex',
            sessionId,
            eventType: 'prompt',
            content: text,
            createdAt: timestamp,
          });
        } else {
          rawEvents.push({
            source: 'codex',
            sessionId,
            eventType: 'note',
            isFinalMessage: true,
            content: text,
            createdAt: timestamp,
          });
          for (const act of extractActionLines(text)) {
            rawEvents.push({
              source: 'codex',
              sessionId,
              eventType: 'note',
              content: act,
              createdAt: timestamp,
            });
          }
        }
        continue;
      }

      if (payloadType === 'user_message' && typeof payload.message === 'string') {
        rawEvents.push({
          source: 'codex',
          sessionId,
          eventType: 'prompt',
          content: payload.message,
          createdAt: timestamp,
        });
        continue;
      }

      if (payloadType === 'agent_message' && typeof payload.message === 'string') {
        rawEvents.push({
          source: 'codex',
          sessionId,
          eventType: 'note',
          isFinalMessage: true,
          content: payload.message,
          createdAt: timestamp,
        });
        continue;
      }

      if (payloadType === 'function_call' || payloadType === 'custom_tool_call' || payloadType === 'local_shell_call') {
        const toolName = String(payload.name ?? payload.tool_name ?? payloadType);
        const argsRaw =
          typeof payload.arguments === 'string'
            ? payload.arguments
            : typeof payload.input === 'string'
              ? payload.input
              : JSON.stringify(payload.arguments ?? payload.action ?? {});

        if (toolName === 'apply_patch' || toolName === 'write_file' || toolName === 'edit_file') {
          const patched = extractPatchedFilesFromApplyPatch(argsRaw);
          if (patched.length > 0) {
            for (const f of patched) {
              rawEvents.push({
                source: 'codex',
                sessionId,
                toolName: 'apply_patch',
                eventType: 'file_edit',
                filePath: f,
                content: `Edited ${f}`,
                createdAt: timestamp,
              });
            }
          } else {
            try {
              const parsedArgs = JSON.parse(argsRaw) as { path?: string; file_path?: string };
              const f = parsedArgs.path || parsedArgs.file_path;
              if (f) {
                rawEvents.push({
                  source: 'codex',
                  sessionId,
                  toolName,
                  eventType: 'file_edit',
                  filePath: f,
                  content: `Edited ${f}`,
                  createdAt: timestamp,
                });
              }
            } catch {
              // Ignore opaque args
            }
          }
        } else if (toolName === 'shell' || toolName === 'exec_command' || payloadType === 'local_shell_call') {
          let cmdText = argsRaw;
          try {
            const parsedArgs = JSON.parse(argsRaw) as { command?: string | string[]; cmd?: string };
            if (Array.isArray(parsedArgs.command)) cmdText = parsedArgs.command.join(' ');
            else if (typeof parsedArgs.command === 'string') cmdText = parsedArgs.command;
            else if (typeof parsedArgs.cmd === 'string') cmdText = parsedArgs.cmd;
          } catch {
            // Keep string command
          }
          if (cmdText) {
            rawEvents.push({
              source: 'codex',
              sessionId,
              toolName: 'shell',
              eventType: 'command',
              command: cmdText,
              commandStatus: 'pass',
              content: cmdText,
              createdAt: timestamp,
            });
          }
        }
        continue;
      }

      if (payloadType === 'exec_command_end' || payloadType === 'function_call_output') {
        const exitCode =
          typeof payload.exit_code === 'number'
            ? payload.exit_code
            : typeof payload.exitCode === 'number'
              ? payload.exitCode
              : undefined;
        const output = redactText(String(payload.output ?? payload.stderr ?? '')).trim();
        const failed = (exitCode !== undefined && exitCode !== 0) || /\b(error:|failed)\b/i.test(output);
        if (failed && output) {
          rawEvents.push({
            source: 'codex',
            sessionId,
            eventType: 'error',
            content: output.slice(0, 600),
            createdAt: timestamp,
          });
        }
        continue;
      }

      if (payloadType === 'turn_aborted' || payloadType === 'session_end' || payloadType === 'shutdown') {
        sawExplicitEnd = true;
        rawEvents.push({
          source: 'codex',
          sessionId,
          eventType: 'session_end',
          content: 'Codex session ended',
          createdAt: timestamp,
        });
      }
    }

    const repoInfo = detectRepoInfo(sessionCwd);
    if (repoInfo && rawEvents.length > 0) {
      const gitRes = collectNewGitCommits(repoInfo.repoRoot, state.gitCursors[repoInfo.repoRoot], 5);
      if (gitRes.latestSha) state.gitCursors[repoInfo.repoRoot] = gitRes.latestSha;
      rawEvents.push(...gitRes.events);
    }

    let endedSent = Boolean(cursor.endedSent);
    if (sawExplicitEnd) {
      endedSent = true;
    } else if (isIdle && !endedSent && (rawEvents.length > 0 || startOffset > 0)) {
      sawExplicitEnd = true;
      endedSent = true;
      rawEvents.push({
        source: 'codex',
        sessionId,
        eventType: 'session_end',
        content: 'Codex session became idle',
        createdAt: new Date(stat.mtimeMs).toISOString(),
      });
    }

    state.codexCursors[filePath] = {
      offset: consumedBytes,
      mtimeMs: stat.mtimeMs,
      sessionId,
      cwd: sessionCwd,
      endedSent,
    };

    const filtered = filterAndNormalizeEvents(rawEvents);
    if (filtered.length > 0) {
      batches.push({
        source: 'codex',
        sessionId,
        sessionEnded: sawExplicitEnd,
        project: {
          name: repoInfo?.name || path.basename(sessionCwd) || 'codex-project',
          repoUrl: sanitizeGitRemoteUrl(repoInfo?.repoUrl ?? null),
          localPathHint: repoInfo?.repoRoot ?? sessionCwd,
        },
        events: filtered,
      });
    }
  }

  return batches;
}
