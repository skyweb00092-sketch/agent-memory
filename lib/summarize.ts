import { randomUUID } from 'node:crypto';
import { and, desc, eq, lte } from 'drizzle-orm';
import { db } from '@/db';
import {
  captures,
  memoryEntries,
  projects,
  sessions,
  type CaptureEventType,
  type CaptureSource,
} from '@/db/schema';
import { redactSecrets } from '@/lib/redact';

export const IDLE_SESSION_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_SUMMARY_WORDS = 120;

export interface CaptureLike {
  eventType: CaptureEventType | string;
  source: CaptureSource | string;
  content: string;
  filePath?: string | null;
  createdAt?: Date | string;
}

export interface SummarySignals {
  topic: string | null;
  editedFiles: string[];
  lastEditedFile: string | null;
  latestCommit: string | null;
  endedOnFailure: boolean;
  lastError: string | null;
  finalMessage: string | null;
  nextSteps: string[];
  lastChange: string;
  nextStep: string;
}

function cleanSingleLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function truncateWords(value: string, maxWords: number): string {
  const words = cleanSingleLine(value).split(' ').filter(Boolean);
  if (words.length <= maxWords) return words.join(' ');
  return words.slice(0, maxWords).join(' ') + '...';
}

function isFailingCommand(content: string): boolean {
  const lower = content.toLowerCase();
  return (
    /\bstatus[=:]?\s*fail(?:ed)?\b/.test(lower) ||
    /\bfailed\b/.test(lower) ||
    /\bexit\s*(?:code)?\s*[=:]?\s*[1-9]\d*\b/.test(lower) ||
    /\berror\b/.test(lower)
  );
}

function isPassingCommand(content: string): boolean {
  const lower = content.toLowerCase();
  return (
    /\bstatus[=:]?\s*pass(?:ed)?\b/.test(lower) ||
    /\bpassed\b/.test(lower) ||
    /\bexit\s*(?:code)?\s*[=:]?\s*0\b/.test(lower)
  );
}

function stripFinalMessagePrefix(content: string): string {
  return content
    .replace(/^(?:AI\s+final\s+message|final\s+message|assistant)\s*:\s*/i, '')
    .trim();
}

function extractCommitSubject(content: string): string {
  const stripped = content.replace(/^commit\s+[0-9a-f]{7,40}\s*[:\-]\s*/i, '');
  const firstLine = stripped.split(/\r?\n/)[0] ?? stripped;
  return cleanSingleLine(firstLine);
}

function extractNextStepLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  const found: string[] = [];
  for (const rawLine of lines) {
    const line = cleanSingleLine(rawLine);
    if (!line) continue;
    if (/(?:\bTODO\b|\bFIXME\b|\bnext\s+step\b|\bblocked\b|\bblocker\b)/i.test(line)) {
      found.push(line);
    }
  }
  return found;
}

export function extractSummarySignals(
  orderedCaptures: CaptureLike[],
  latestProjectCommit?: string | null
): SummarySignals {
  let topic: string | null = null;
  const editedFiles: string[] = [];
  let lastEditedFile: string | null = null;
  let latestCommit: string | null = latestProjectCommit
    ? extractCommitSubject(redactSecrets(latestProjectCommit))
    : null;
  let finalMessage: string | null = null;
  const nextSteps: string[] = [];

  let lastCommandWasFailure = false;
  let lastError: string | null = null;

  for (const ev of orderedCaptures) {
    const safeContent = cleanSingleLine(redactSecrets(ev.content));
    const safePath = ev.filePath ? cleanSingleLine(redactSecrets(ev.filePath)) : null;

    if (ev.eventType === 'prompt' && !topic && safeContent) {
      topic = truncateWords(safeContent, 16);
    }

    if (ev.eventType === 'file_edit') {
      const target = safePath || safeContent;
      if (target) {
        if (!editedFiles.includes(target)) {
          editedFiles.push(target);
        }
        lastEditedFile = target;
      }
    }

    if (ev.eventType === 'commit' && safeContent) {
      latestCommit = extractCommitSubject(safeContent);
    }

    if (ev.eventType === 'command') {
      if (isFailingCommand(safeContent)) {
        lastCommandWasFailure = true;
        lastError = truncateWords(safeContent, 18);
      } else if (isPassingCommand(safeContent)) {
        lastCommandWasFailure = false;
      }
    }

    if (ev.eventType === 'error' && safeContent) {
      lastCommandWasFailure = true;
      lastError = truncateWords(safeContent, 18);
    }

    if (ev.eventType === 'note' && safeContent) {
      finalMessage = truncateWords(stripFinalMessagePrefix(ev.content), 22);
    }

    for (const step of extractNextStepLines(redactSecrets(ev.content))) {
      if (!nextSteps.includes(step)) {
        nextSteps.push(step);
      }
    }
  }

  const endedOnFailure = lastCommandWasFailure;

  let lastChange = 'No file edits or commits captured yet.';
  if (lastEditedFile && latestCommit) {
    lastChange = `Edited ${lastEditedFile}; commit "${truncateWords(latestCommit, 12)}"`;
  } else if (lastEditedFile) {
    lastChange = `Edited ${lastEditedFile}`;
  } else if (latestCommit) {
    lastChange = `Commit "${truncateWords(latestCommit, 14)}"`;
  } else if (finalMessage) {
    lastChange = truncateWords(finalMessage, 16);
  }

  let nextStep = 'Review latest captures and continue from this checkpoint.';
  if (nextSteps.length > 0) {
    nextStep = truncateWords(nextSteps[nextSteps.length - 1], 18);
  } else if (endedOnFailure && lastError) {
    nextStep = `Fix failing command: ${truncateWords(lastError, 14)}`;
  } else if (finalMessage) {
    nextStep = truncateWords(finalMessage, 18);
  }

  return {
    topic,
    editedFiles,
    lastEditedFile,
    latestCommit,
    endedOnFailure,
    lastError,
    finalMessage,
    nextSteps,
    lastChange,
    nextStep,
  };
}

function enforceWordCap(text: string, maxWords: number): string {
  const words = cleanSingleLine(text).split(' ').filter(Boolean);
  if (words.length <= maxWords) return words.join(' ');
  return words.slice(0, maxWords).join(' ').replace(/[.,;:]+$/, '') + '.';
}

export function composeWhereYouStoppedParagraph(input: {
  projectName: string;
  captures: CaptureLike[];
  latestProjectCommit?: string | null;
}): SummarySignals & { text: string } {
  const signals = extractSummarySignals(input.captures, input.latestProjectCommit);

  const doingSentence = signals.topic
    ? `Working on ${input.projectName}: ${signals.topic}.`
    : `Working on ${input.projectName}.`;

  const filePart = signals.lastEditedFile
    ? `Last edited ${signals.lastEditedFile}.`
    : '';
  const commitPart = signals.latestCommit
    ? `Latest commit: ${truncateWords(signals.latestCommit, 14)}.`
    : '';
  const failurePart = signals.endedOnFailure
    ? `Session ended on a failing command (${signals.lastError ? truncateWords(signals.lastError, 14) : 'command failed'}).`
    : '';

  const noteWordBudget = failurePart ? 14 : 18;
  const finalPart =
    signals.finalMessage &&
    signals.finalMessage.toLowerCase() !== (signals.nextSteps[0] ?? '').toLowerCase()
      ? `Note: ${truncateWords(signals.finalMessage, noteWordBudget)}.`
      : '';

  const nextPart =
    signals.nextSteps.length > 0
      ? `Next: ${truncateWords(signals.nextSteps[signals.nextSteps.length - 1], 16)}.`
      : signals.endedOnFailure
        ? 'Next: resolve the failing command before continuing.'
        : '';

  // Prioritize preserving critical facts (file, commit, failing command, next step) within <= 120 words.
  const coreParts = [doingSentence, failurePart, filePart, commitPart, nextPart].filter(Boolean);
  const fullParts = [doingSentence, failurePart, filePart, commitPart, finalPart, nextPart].filter(Boolean);

  let combined = cleanSingleLine(fullParts.join(' '));
  if (combined.split(' ').filter(Boolean).length > MAX_SUMMARY_WORDS) {
    // Drop verbose topic/finalMessage padding first while preserving filePart, commitPart, failurePart, nextPart
    const compactDoing = `Working on ${input.projectName}.`;
    const prioritized = [
      compactDoing,
      failurePart,
      filePart,
      commitPart,
      nextPart,
      finalPart,
    ].filter(Boolean);
    combined = cleanSingleLine(prioritized.join(' '));
    if (combined.split(' ').filter(Boolean).length > MAX_SUMMARY_WORDS) {
      const bareCore = cleanSingleLine(
        [
          compactDoing,
          signals.endedOnFailure ? 'Ended on a failing command.' : '',
          signals.lastEditedFile ? `Last edited ${signals.lastEditedFile}.` : '',
          signals.latestCommit ? `Commit: ${truncateWords(signals.latestCommit, 10)}.` : '',
          signals.nextSteps.length > 0
            ? `Next: ${truncateWords(signals.nextSteps[signals.nextSteps.length - 1], 12)}.`
            : '',
        ]
          .filter(Boolean)
          .join(' ')
      );
      combined = enforceWordCap(bareCore || coreParts.join(' '), MAX_SUMMARY_WORDS);
    }
  }

  return {
    ...signals,
    text: redactSecrets(combined),
  };
}

export async function summarizeSession(
  userId: string,
  sessionId: string,
  options?: { markStatus?: 'ended' | 'idle' }
) {
  const [session] = await db
    .select()
    .from(sessions)
    .where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId)))
    .limit(1);

  if (!session) return null;

  const [project] = await db
    .select()
    .from(projects)
    .where(and(eq(projects.id, session.projectId), eq(projects.userId, userId)))
    .limit(1);

  if (!project) return null;

  const sessionCaptures = await db
    .select()
    .from(captures)
    .where(and(eq(captures.userId, userId), eq(captures.sessionId, session.id)))
    .orderBy(captures.createdAt);

  const meaningful = sessionCaptures.filter((c) => c.eventType !== 'session_end');
  if (meaningful.length === 0) {
    if (options?.markStatus) {
      await db
        .update(sessions)
        .set({
          status: options.markStatus,
          ...(options.markStatus === 'ended' ? { endedAt: new Date() } : {}),
        })
        .where(eq(sessions.id, session.id));
    }
    return null;
  }

  let latestProjectCommit: string | null = null;
  if (!meaningful.some((c) => c.eventType === 'commit')) {
    const [commitRow] = await db
      .select({ content: captures.content })
      .from(captures)
      .where(
        and(
          eq(captures.userId, userId),
          eq(captures.projectId, project.id),
          eq(captures.eventType, 'commit')
        )
      )
      .orderBy(desc(captures.createdAt))
      .limit(1);
    latestProjectCommit = commitRow?.content ?? null;
  }

  const composed = composeWhereYouStoppedParagraph({
    projectName: project.name,
    captures: meaningful,
    latestProjectCommit,
  });

  const now = new Date();
  const entryId = `mem-${randomUUID().slice(0, 12)}`;

  const [saved] = await db
    .insert(memoryEntries)
    .values({
      id: entryId,
      userId,
      projectId: project.id,
      sessionId: session.id,
      kind: 'where_you_stopped',
      text: composed.text,
      createdAt: now,
    })
    .onConflictDoUpdate({
      target: [memoryEntries.userId, memoryEntries.sessionId, memoryEntries.kind],
      set: {
        text: composed.text,
        createdAt: now,
      },
    })
    .returning();

  const nextStatus = options?.markStatus ?? 'ended';
  await db
    .update(sessions)
    .set({
      status: nextStatus,
      ...(nextStatus === 'ended' && !session.endedAt ? { endedAt: now } : {}),
    })
    .where(eq(sessions.id, session.id));

  await db.update(projects).set({ updatedAt: now }).where(eq(projects.id, project.id));

  return {
    entry: saved,
    signals: composed,
  };
}

export async function summarizeIdleSessionsForUser(
  userId: string,
  now: Date = new Date()
) {
  const cutoff = new Date(now.getTime() - IDLE_SESSION_TIMEOUT_MS);
  const idleSessions = await db
    .select({ id: sessions.id })
    .from(sessions)
    .where(
      and(
        eq(sessions.userId, userId),
        eq(sessions.status, 'active'),
        lte(sessions.lastEventAt, cutoff)
      )
    )
    .limit(20);

  const results = [];
  for (const s of idleSessions) {
    const res = await summarizeSession(userId, s.id, { markStatus: 'idle' });
    if (res) results.push(res);
  }
  return results;
}
