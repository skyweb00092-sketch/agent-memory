import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, gt, inArray } from 'drizzle-orm';
import { db } from '@/db';
import {
  consumerOffsets,
  memories,
  memorySources,
  profiles,
  projects,
  sessionEvents,
  sessionSummaries,
  sessions,
  tasks,
} from '@/db/schema';
import type { InsertedSessionEvent } from '@/lib/events/types';
import {
  detectTopicKey,
  extractKeywords,
  extractRuleMemoriesFromEvent,
  normalizeMemoryText,
} from '@/lib/extract/rules';
import {
  computeLocalEmbedding,
  cosineSimilarity,
  LOCAL_EMBEDDING_MODEL,
  normalizeEmbeddingInput,
} from '@/lib/search/embedLocal';

function keywordOverlapRatio(a: string, b: string): number {
  const ka = new Set(extractKeywords(a));
  const kb = new Set(extractKeywords(b));
  if (ka.size === 0 || kb.size === 0) return 0;
  let inter = 0;
  for (const w of ka) {
    if (kb.has(w)) inter += 1;
  }
  return inter / Math.max(1, Math.min(ka.size, kb.size));
}

export async function drainMemoryConsumer(projectId: string): Promise<{
  processed: number;
  lastSeq: number;
}> {
  let totalProcessed = 0;
  let lastSeq = 0;

  while (true) {
    const batchResult = await db.transaction(async (tx) => {
      const [proj] = await tx
        .select()
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1);
      if (!proj) return { count: 0, lastSeq: 0, done: true };

      await tx
        .insert(consumerOffsets)
        .values({ consumer: 'memory', projectId, lastSeq: 0 })
        .onConflictDoNothing();

      const [offsetRow] = await tx
        .select()
        .from(consumerOffsets)
        .where(and(eq(consumerOffsets.consumer, 'memory'), eq(consumerOffsets.projectId, projectId)))
        .for('update');

      const cursorSeq = Number(offsetRow?.lastSeq ?? 0);

      const rawEvents = await tx
        .select()
        .from(sessionEvents)
        .where(and(eq(sessionEvents.projectId, projectId), gt(sessionEvents.seq, cursorSeq)))
        .orderBy(asc(sessionEvents.seq))
        .limit(500);

      if (rawEvents.length === 0) {
        return { count: 0, lastSeq: cursorSeq, done: true };
      }

      const events: InsertedSessionEvent[] = rawEvents.map((r) => ({
        ...r,
        seq: Number(r.seq),
        sourceTool: r.sourceTool as InsertedSessionEvent['sourceTool'],
        type: r.type as InsertedSessionEvent['type'],
        payload: r.payload ?? {},
      }));

      // Identify subagent sessions to exclude unless captureSubagents is true
      const subagentSessionIds = new Set(
        (
          await tx
            .select({ externalSessionId: sessions.externalSessionId })
            .from(sessions)
            .where(and(eq(sessions.projectId, projectId), eq(sessions.isSubagent, true)))
        ).map((s) => s.externalSessionId)
      );

      // Load existing sourced event IDs for replay idempotency (C03)
      const eventIds = events.map((e) => e.id);
      const alreadySourcedEventIds = new Set(
        eventIds.length > 0
          ? (
              await tx
                .select({ eventId: memorySources.eventId })
                .from(memorySources)
                .where(inArray(memorySources.eventId, eventIds))
            ).map((r) => r.eventId)
          : []
      );

      let maxSeqProcessed = cursorSeq;
      const editEventsBySession = new Map<string, InsertedSessionEvent[]>();

      for (const ev of events) {
        maxSeqProcessed = ev.seq;

        if (!proj.captureSubagents && subagentSessionIds.has(ev.sessionId)) {
          continue;
        }
        if (alreadySourcedEventIds.has(ev.id)) {
          continue;
        }

        if (ev.type === 'file_edit') {
          const list = editEventsBySession.get(ev.sessionId) ?? [];
          list.push(ev);
          editEventsBySession.set(ev.sessionId, list);
          continue;
        }

        const { candidates, resolutionSignals } = extractRuleMemoriesFromEvent(ev);

        // Apply resolution signals to matching latest next_step memories
        for (const sig of resolutionSignals) {
          const sigKeywords = new Set(extractKeywords(sig));
          if (sigKeywords.size === 0) continue;
          const openNextSteps = await tx
            .select()
            .from(memories)
            .where(
              and(
                eq(memories.projectId, projectId),
                eq(memories.kind, 'next_step'),
                eq(memories.isLatest, true),
                eq(memories.isForgotten, false)
              )
            );
          for (const ns of openNextSteps) {
            const nsKw = extractKeywords(ns.text);
            const overlap = nsKw.filter((k) => sigKeywords.has(k));
            if (overlap.length > 0) {
              await tx
                .update(memories)
                .set({
                  isLatest: false,
                  forgetReason: 'resolved',
                  updatedAt: ev.occurredAt,
                })
                .where(eq(memories.id, ns.id));
              await tx
                .insert(memorySources)
                .values({ memoryId: ns.id, eventId: ev.id })
                .onConflictDoNothing();
            }
          }
        }

        // Also resolve next_steps whose linked task identifier transitioned to completed
        if (ev.type === 'task_change' || ev.type === 'commit') {
          const completedTasks = await tx
            .select({ identifier: tasks.identifier, title: tasks.title })
            .from(tasks)
            .where(and(eq(tasks.projectId, projectId), eq(tasks.status, 'done')));
          if (completedTasks.length > 0) {
            const openNextSteps = await tx
              .select()
              .from(memories)
              .where(
                and(
                  eq(memories.projectId, projectId),
                  eq(memories.kind, 'next_step'),
                  eq(memories.isLatest, true)
                )
              );
            for (const ns of openNextSteps) {
              const lowerText = ns.text.toLowerCase();
              const matchedTask = completedTasks.find(
                (t) =>
                  lowerText.includes(t.identifier.toLowerCase()) ||
                  keywordOverlapRatio(ns.text, t.title) >= 0.5
              );
              if (matchedTask) {
                await tx
                  .update(memories)
                  .set({
                    isLatest: false,
                    forgetReason: 'resolved',
                    updatedAt: ev.occurredAt,
                  })
                  .where(eq(memories.id, ns.id));
              }
            }
          }
        }

        for (const cand of candidates) {
          const candVec =
            normalizeEmbeddingInput(cand.embedding)?.vector ??
            computeLocalEmbedding(cand.text);
          const candModel = cand.embeddingModel || LOCAL_EMBEDDING_MODEL;

          const existingSameKind = await tx
            .select()
            .from(memories)
            .where(
              and(
                eq(memories.projectId, projectId),
                eq(memories.kind, cand.kind),
                eq(memories.isLatest, true),
                eq(memories.isForgotten, false)
              )
            )
            .orderBy(desc(memories.occurredAt));

          // 1. Exact normalized match -> bump source_count without creating a new version
          const exactMatch = existingSameKind.find(
            (m) => m.normalizedText === cand.normalizedText
          );
          if (exactMatch) {
            await tx
              .update(memories)
              .set({
                sourceCount: exactMatch.sourceCount + 1,
                lastEventSeq: ev.seq,
                updatedAt: ev.occurredAt,
              })
              .where(eq(memories.id, exactMatch.id));
            await tx
              .insert(memorySources)
              .values({ memoryId: exactMatch.id, eventId: ev.id })
              .onConflictDoNothing();
            continue;
          }

          // 2. Consolidation/update check (>=0.85 vector similarity OR same topic OR strong keyword overlap)
          let matchToUpdate: (typeof existingSameKind)[number] | undefined;
          for (const existing of existingSameKind) {
            const existingVec = Array.isArray(existing.embedding)
              ? (existing.embedding as number[])
              : computeLocalEmbedding(existing.text);
            const sim = cosineSimilarity(existingVec, candVec);
            const sameTopic =
              cand.topicKey !== null &&
              detectTopicKey(existing.text) === cand.topicKey;
            const kwOverlap = keywordOverlapRatio(existing.text, cand.text);

            if (sim >= 0.85 || sameTopic || (cand.kind === 'decision' && kwOverlap >= 0.45)) {
              matchToUpdate = existing;
              break;
            }
          }

          if (matchToUpdate) {
            const newId = `mem-${randomUUID().slice(0, 12)}`;
            // Detect conflict if previous version came within 10 minutes from another tool
            const priorSources = await tx
              .select({ sourceTool: sessionEvents.sourceTool })
              .from(memorySources)
              .innerJoin(sessionEvents, eq(sessionEvents.id, memorySources.eventId))
              .where(eq(memorySources.memoryId, matchToUpdate.id));
            const withinTenMin =
              Math.abs(ev.occurredAt.getTime() - matchToUpdate.occurredAt.getTime()) <=
              10 * 60 * 1000;
            const differentTool = priorSources.some((s) => s.sourceTool !== ev.sourceTool);
            const needsReview = withinTenMin && differentTool;

            // Latest by occurred_at then seq wins as current version
            await tx
              .update(memories)
              .set({
                isLatest: false,
                nextVersionId: newId,
                updatedAt: ev.occurredAt,
              })
              .where(eq(memories.id, matchToUpdate.id));

            await tx.insert(memories).values({
              id: newId,
              userId: ev.userId,
              projectId,
              kind: cand.kind,
              text: cand.text,
              normalizedText: cand.normalizedText,
              version: matchToUpdate.version + 1,
              parentMemoryId: matchToUpdate.id,
              rootMemoryId: matchToUpdate.rootMemoryId,
              isLatest: true,
              isStatic: cand.isStatic,
              isForgotten: false,
              relation: 'updates',
              updatesMemoryId: matchToUpdate.id,
              sourceCount: 1,
              needsReview,
              embedding: candVec,
              embeddingModel: candModel,
              lastEventSeq: ev.seq,
              occurredAt: ev.occurredAt,
              createdAt: ev.occurredAt,
              updatedAt: ev.occurredAt,
            });

            await tx
              .insert(memorySources)
              .values({ memoryId: newId, eventId: ev.id })
              .onConflictDoNothing();
          } else {
            const newId = `mem-${randomUUID().slice(0, 12)}`;
            await tx.insert(memories).values({
              id: newId,
              userId: ev.userId,
              projectId,
              kind: cand.kind,
              text: cand.text,
              normalizedText: cand.normalizedText,
              version: 1,
              parentMemoryId: null,
              rootMemoryId: newId,
              isLatest: true,
              isStatic: cand.isStatic,
              isForgotten: false,
              relation: null,
              updatesMemoryId: null,
              sourceCount: 1,
              needsReview: false,
              embedding: candVec,
              embeddingModel: candModel,
              lastEventSeq: ev.seq,
              occurredAt: ev.occurredAt,
              createdAt: ev.occurredAt,
              updatedAt: ev.occurredAt,
            });

            await tx
              .insert(memorySources)
              .values({ memoryId: newId, eventId: ev.id })
              .onConflictDoNothing();
          }
        }
      }

      // Attach file_edit events per session to a consolidated session workspace fact memory
      // so provenance links every edited file's session_event_id cleanly (C02 & C03 idempotent).
      for (const [sessionId, editEvs] of editEventsBySession.entries()) {
        const latestEdit = editEvs[editEvs.length - 1];
        const files = Array.from(
          new Set(
            editEvs
              .map((e) => String((e.payload as { file?: string })?.file ?? '').trim())
              .filter(Boolean)
          )
        );
        if (files.length === 0) continue;

        const sessionTag = `session:${sessionId}`;
        const [existingEditMem] = await tx
          .select()
          .from(memories)
          .where(
            and(
              eq(memories.projectId, projectId),
              eq(memories.rootMemoryId, sessionTag),
              eq(memories.isLatest, true)
            )
          )
          .limit(1);

        if (existingEditMem) {
          for (const ev of editEvs) {
            await tx
              .insert(memorySources)
              .values({ memoryId: existingEditMem.id, eventId: ev.id })
              .onConflictDoNothing();
          }
          const combinedFiles = Array.from(
            new Set([
              ...files,
              ...(existingEditMem.text
                .replace(/^Edited files in session [^:]+:\s*/i, '')
                .split(',')
                .map((x) => x.trim())
                .filter(Boolean)),
            ])
          );
          const nextText = `Edited files in session ${sessionId}: ${combinedFiles.join(', ')}`;
          await tx
            .update(memories)
            .set({
              text: nextText,
              normalizedText: normalizeMemoryText(nextText),
              embedding: computeLocalEmbedding(nextText),
              embeddingModel: LOCAL_EMBEDDING_MODEL,
              lastEventSeq: latestEdit.seq,
              updatedAt: latestEdit.occurredAt,
            })
            .where(eq(memories.id, existingEditMem.id));
        } else {
          const memId = `mem-edits-${randomUUID().slice(0, 10)}`;
          const memText = `Edited files in session ${sessionId}: ${files.join(', ')}`;
          await tx.insert(memories).values({
            id: memId,
            userId: proj.userId,
            projectId,
            kind: 'fact',
            text: memText,
            normalizedText: normalizeMemoryText(memText),
            version: 1,
            rootMemoryId: sessionTag,
            isLatest: true,
            isStatic: false,
            isForgotten: false,
            sourceCount: editEvs.length,
            needsReview: false,
            embedding: computeLocalEmbedding(memText),
            embeddingModel: LOCAL_EMBEDDING_MODEL,
            lastEventSeq: latestEdit.seq,
            occurredAt: latestEdit.occurredAt,
            createdAt: latestEdit.occurredAt,
            updatedAt: latestEdit.occurredAt,
          });
          for (const ev of editEvs) {
            await tx
              .insert(memorySources)
              .values({ memoryId: memId, eventId: ev.id })
              .onConflictDoNothing();
          }
        }
      }

      // Rebuild profiles row (Persistent static <= 10 + Recent dynamic <= 5)
      const latestMemories = await tx
        .select()
        .from(memories)
        .where(
          and(
            eq(memories.projectId, projectId),
            eq(memories.isLatest, true),
            eq(memories.isForgotten, false)
          )
        )
        .orderBy(desc(memories.sourceCount), desc(memories.occurredAt));

      const staticFacts = latestMemories
        .filter(
          (m) =>
            m.isStatic &&
            ['convention', 'setup', 'preference', 'decision'].includes(m.kind) &&
            m.sourceCount >= 2
        )
        .slice(0, 10)
        .map((m) => m.text);

      // Fallback include top static decisions if <2 repeated yet, only when sourceCount >= 2 preferred
      const openSteps = latestMemories
        .filter((m) => m.kind === 'next_step' || m.kind === 'blocker')
        .slice(0, 4)
        .map((m) => `[${m.kind}] ${m.text}`);

      const [latestSummary] = await tx
        .select()
        .from(sessionSummaries)
        .where(eq(sessionSummaries.projectId, projectId))
        .orderBy(desc(sessionSummaries.updatedAt))
        .limit(1);

      const dynamicLines = [
        ...(latestSummary ? [latestSummary.summary] : []),
        ...openSteps,
      ].slice(0, 5);

      await tx
        .insert(profiles)
        .values({
          projectId,
          userId: proj.userId,
          static: staticFacts,
          dynamic: dynamicLines,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: profiles.projectId,
          set: {
            static: staticFacts,
            dynamic: dynamicLines,
            updatedAt: new Date(),
          },
        });

      await tx
        .update(consumerOffsets)
        .set({
          lastSeq: maxSeqProcessed,
          lastError: null,
          updatedAt: new Date(),
        })
        .where(
          and(eq(consumerOffsets.consumer, 'memory'), eq(consumerOffsets.projectId, projectId))
        );

      return {
        count: events.length,
        lastSeq: maxSeqProcessed,
        done: events.length < 500,
      };
    });

    totalProcessed += batchResult.count;
    lastSeq = batchResult.lastSeq;
    if (batchResult.done) break;
  }

  return { processed: totalProcessed, lastSeq };
}
