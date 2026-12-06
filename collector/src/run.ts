import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import {
  detectGitMetadata,
  extractSubagentsFromStreamJson,
  parseJsonlLinesToEvents,
  resolveChildTranscriptPath,
} from './parsers';
import { redactText } from './redact';
import { postBatchOrSpool } from './upload';

export async function processStreamJsonLines(input: {
  lines: string[];
  repoRoot?: string;
  overrideUrl?: string;
  exitCode?: number;
  childTranscriptMap?: Record<string, string>;
}): Promise<{
  parentSessionId: string;
  childSessionIds: string[];
  eventsPrepared: number;
  uploadedOk: boolean;
  spooled: boolean;
}> {
  const git = detectGitMetadata(input.repoRoot || process.cwd());
  let parentSessionId = `agy-${randomUUID().slice(0, 8)}`;
  let currentModel: string | null = null;
  const collectedEvents: Array<Record<string, unknown>> = [];

  for (let i = 0; i < input.lines.length; i++) {
    const raw = input.lines[i];
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (rec.conversationId && typeof rec.conversationId === 'string') {
      parentSessionId = rec.conversationId;
    } else if (rec.session_id && typeof rec.session_id === 'string') {
      parentSessionId = rec.session_id;
    }

    if (typeof rec.modelName === 'string' && rec.modelName) currentModel = rec.modelName;
    if (typeof rec.model_name === 'string' && rec.model_name) currentModel = rec.model_name;

    const kind = String(rec.kind ?? rec.type ?? '');
    if (kind === 'init') {
      collectedEvents.push({
        sourceTool: 'antigravity',
        sessionId: parentSessionId,
        type: 'session_start',
        modelName: currentModel,
        occurredAt: rec.timestamp ?? new Date().toISOString(),
        idempotencyKey: `run-init-${parentSessionId}-${i}`,
        payload: { prompt: redactText(String(rec.prompt ?? rec.lastUserInput ?? '')).text },
      });
    } else if (kind === 'step_update') {
      const parsed = parseJsonlLinesToEvents({
        lines: [raw],
        defaultSourceTool: 'antigravity',
        defaultSessionId: parentSessionId,
        generation: 0,
        offsetStart: i,
        repoRoot: git.localPathHint,
      });
      for (const ev of parsed.events) {
        if (!ev.modelName && currentModel) ev.modelName = currentModel;
        collectedEvents.push(ev);
      }
    } else if (kind === 'result') {
      const finalMsg = redactText(String(rec.content ?? rec.message ?? rec.summary ?? '')).text;
      collectedEvents.push({
        sourceTool: 'antigravity',
        sessionId: parentSessionId,
        type: 'assistant_final',
        modelName: currentModel,
        occurredAt: rec.timestamp ?? new Date().toISOString(),
        idempotencyKey: `run-result-${parentSessionId}-${i}`,
        payload: {
          content: finalMsg,
          exitCode: input.exitCode ?? 0,
        },
      });
    }
  }

  collectedEvents.push({
    sourceTool: 'antigravity',
    sessionId: parentSessionId,
    type: 'session_end',
    modelName: currentModel,
    endReason: 'stop',
    occurredAt: new Date().toISOString(),
    idempotencyKey: `run-stop-${parentSessionId}`,
    payload: { exitCode: input.exitCode ?? 0 },
  });

  // Backfill subagent child transcripts from subagent_info.subagents[]
  const subagents = extractSubagentsFromStreamJson(input.lines);
  const childSessionIds: string[] = [];

  for (const sub of subagents) {
    childSessionIds.push(sub.conversationId);
    const childPath =
      input.childTranscriptMap?.[sub.conversationId] ??
      resolveChildTranscriptPath(sub.conversationId, sub.logUri);

    collectedEvents.push({
      sourceTool: 'antigravity',
      sessionId: sub.conversationId,
      parentSessionId,
      isSubagent: true,
      subagentType: sub.typeName ?? sub.role ?? 'subagent',
      type: 'session_start',
      modelName: currentModel,
      occurredAt: new Date().toISOString(),
      idempotencyKey: `run-sub-start-${parentSessionId}-${sub.conversationId}`,
      payload: {
        role: sub.role ?? sub.typeName,
        parentSessionId,
      },
    });

    if (childPath && fs.existsSync(childPath)) {
      const childLines = fs
        .readFileSync(childPath, 'utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const parsedChild = parseJsonlLinesToEvents({
        lines: childLines,
        defaultSourceTool: 'antigravity',
        defaultSessionId: sub.conversationId,
        generation: 0,
        offsetStart: 0,
        repoRoot: git.localPathHint,
      });
      for (const cev of parsedChild.events) {
        cev.parentSessionId = parentSessionId;
        cev.isSubagent = true;
        cev.subagentType = sub.typeName ?? sub.role ?? 'subagent';
        collectedEvents.push(cev);
      }
    }

    collectedEvents.push({
      sourceTool: 'antigravity',
      sessionId: sub.conversationId,
      parentSessionId,
      isSubagent: true,
      subagentType: sub.typeName ?? sub.role ?? 'subagent',
      type: 'session_end',
      endReason: 'stop',
      occurredAt: new Date().toISOString(),
      idempotencyKey: `run-sub-end-${parentSessionId}-${sub.conversationId}`,
      payload: {},
    });
  }

  const res = await postBatchOrSpool(
    {
      projectName: git.projectName,
      repoUrl: git.repoUrl,
      localPathHint: git.localPathHint,
      defaultBranch: git.defaultBranch,
      events: collectedEvents,
    },
    { overrideUrl: input.overrideUrl }
  );

  return {
    parentSessionId,
    childSessionIds,
    eventsPrepared: collectedEvents.length,
    uploadedOk: res.ok,
    spooled: res.spooled,
  };
}

export async function runWrappedCommand(cmdArgs: string[]): Promise<number> {
  if (cmdArgs.length === 0) {
    throw new Error('Usage: amc run -- <command> [args...]');
  }
  const [cmd, ...args] = cmdArgs;
  const capturedLines: string[] = [];
  let lineBuffer = '';

  const exitCode = await new Promise<number>((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['inherit', 'pipe', 'pipe'] });
    child.stdout.on('data', (chunk: Buffer) => {
      process.stdout.write(chunk);
      lineBuffer += chunk.toString('utf8');
      let nlIdx: number;
      while ((nlIdx = lineBuffer.indexOf('\n')) >= 0) {
        const line = lineBuffer.slice(0, nlIdx).trim();
        lineBuffer = lineBuffer.slice(nlIdx + 1);
        if (line.startsWith('{')) capturedLines.push(line);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      process.stderr.write(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });

  if (lineBuffer.trim().startsWith('{')) {
    capturedLines.push(lineBuffer.trim());
  }

  if (capturedLines.length > 0) {
    await processStreamJsonLines({
      lines: capturedLines,
      exitCode,
    });
  }

  return exitCode;
}
