import { Show, SignInButton, SignUpButton } from '@clerk/nextjs';
import { auth } from '@clerk/nextjs/server';
import { Suspense } from 'react';
import { WorkspaceShell, type WorkspacePayload } from '@/components/WorkspaceShell';
import { getWorkspaceSnapshot } from '@/lib/workspace';

async function AuthenticatedWorkspace() {
  const { userId } = await auth();
  if (!userId) {
    return null;
  }

  const raw = await getWorkspaceSnapshot(userId);
  const payload: WorkspacePayload = {
    projects: raw.projects.map((p) => ({
      id: p.id,
      name: p.name,
      summary: p.summary,
      whereYouStopped: p.whereYouStopped,
      taskPrefix: p.taskPrefix,
      repoUrl: p.repoUrl,
      defaultBranch: p.defaultBranch,
      captureEnabled: p.captureEnabled,
      aiExtractorEnabled: p.aiExtractorEnabled,
      captureSubagents: p.captureSubagents,
      maxSeq: p.maxSeq,
      pipelineLag: p.pipelineLag,
      lastConfirmedCheckpoint: p.lastConfirmedCheckpoint ?? null,
      nextCheckpointSeq: p.nextCheckpointSeq,
      updatedAt: p.updatedAt.toISOString(),
    })),
    activeProject: raw.activeProject
      ? {
          id: raw.activeProject.id,
          name: raw.activeProject.name,
          summary: raw.activeProject.summary,
          whereYouStopped: raw.activeProject.whereYouStopped,
          taskPrefix: raw.activeProject.taskPrefix,
          repoUrl: raw.activeProject.repoUrl,
          defaultBranch: raw.activeProject.defaultBranch,
          captureEnabled: raw.activeProject.captureEnabled,
          aiExtractorEnabled: raw.activeProject.aiExtractorEnabled,
          captureSubagents: raw.activeProject.captureSubagents,
          maxSeq:
            raw.projects.find((p) => p.id === raw.activeProject?.id)?.maxSeq ?? 0,
          pipelineLag:
            raw.projects.find((p) => p.id === raw.activeProject?.id)?.pipelineLag ?? 0,
          lastConfirmedCheckpoint: raw.activeProject.lastConfirmedCheckpoint ?? null,
          nextCheckpointSeq: raw.activeProject.nextCheckpointSeq,
          updatedAt: raw.activeProject.updatedAt.toISOString(),
          nextTask: raw.activeProject.nextTask,
        }
      : null,
    workflowStates: raw.workflowStates.map((s) => ({
      id: s.id,
      name: s.name,
      category: s.category,
      position: s.position,
    })),
    tasks: raw.tasks.map((t) => ({
      id: t.id,
      projectId: t.projectId,
      identifier: t.identifier,
      title: t.title,
      description: t.description,
      status: t.status,
      priority: t.priority,
      workflowStateId: t.workflowStateId,
      approvalStatus: t.approvalStatus,
      contextNotes: t.contextNotes,
      unfinishedNotes: t.unfinishedNotes,
      completedAt: t.completedAt ? t.completedAt.toISOString() : null,
      updatedAt: t.updatedAt.toISOString(),
    })),
    taskActivity: raw.taskActivity.map((a) => ({
      id: a.id,
      taskId: a.taskId,
      field: a.field,
      oldValue: a.oldValue,
      newValue: a.newValue,
      actorType: a.actorType,
      actorName: a.actorName,
      sourceTool: a.sourceTool,
      sourceEventId: a.sourceEventId,
      createdAt: a.createdAt.toISOString(),
    })),
    memories: raw.memories.map((m) => ({
      id: m.id,
      kind: m.kind,
      text: m.text,
      version: m.version,
      parentMemoryId: m.parentMemoryId,
      rootMemoryId: m.rootMemoryId,
      isLatest: m.isLatest,
      isStatic: m.isStatic,
      sourceCount: m.sourceCount,
      needsReview: m.needsReview,
      forgetReason: m.forgetReason,
      occurredAt: m.occurredAt.toISOString(),
    })),
    profile: raw.profile
      ? { static: raw.profile.static, dynamic: raw.profile.dynamic }
      : null,
    recentEvents: raw.recentEvents.map((ev) => ({
      id: ev.id,
      seq: Number(ev.seq),
      sessionId: ev.sessionId,
      sourceTool: ev.sourceTool,
      type: ev.type,
      modelName: ev.modelName,
      payload: ev.payload,
      occurredAt: ev.occurredAt.toISOString(),
    })),
    redactionAudit: raw.redactionAudit,
    connections: raw.connections.map((c) => ({
      connectionId: c.connectionId,
      userId: c.userId,
      agentName: c.agentName,
      status: c.status,
      createdAt: c.createdAt.toISOString(),
      revokedAt: c.revokedAt ? c.revokedAt.toISOString() : null,
    })),
    captureTokens: raw.captureTokens.map((t) => ({
      id: t.id,
      connectionId: t.connectionId,
      tokenLast4: t.tokenLast4,
      scopes: t.scopes,
      deviceId: t.deviceId,
      createdAt: t.createdAt.toISOString(),
      lastUsedAt: t.lastUsedAt ? t.lastUsedAt.toISOString() : null,
      revokedAt: t.revokedAt ? t.revokedAt.toISOString() : null,
    })),
    devices: raw.devices.map((d) => ({
      id: d.id,
      name: d.name,
      platform: d.platform,
      lastSeenAt: d.lastSeenAt.toISOString(),
    })),
    diagnostics: raw.diagnostics.map((d) => ({
      requestId: d.requestId,
      timestamp: d.timestamp.toISOString(),
      operation: d.operation,
      connectionId: d.connectionId,
      status: d.status,
      durationMs: d.durationMs,
    })),
    checkpointDisclaimer: raw.checkpointDisclaimer,
  };

  return <WorkspaceShell initialData={payload} />;
}

export default function HomePage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-[#ffffff]" />}>
      <Show when="signed-out">
        <div className="min-h-screen bg-[#ffffff] text-[#000000]">
          <header className="border-b border-[#e6e6e6] px-6 py-4">
            <div className="mx-auto flex max-w-[1000px] items-center justify-between">
              <div className="flex items-center gap-3">
                <span className="inline-flex h-8 w-8 items-center justify-center rounded-[10px] bg-[#000000] text-[13px] font-semibold text-[#ffffff]">
                  AM
                </span>
                <span className="text-[18px] tracking-[-0.01em] text-[#000000]">
                  Agent Memory
                </span>
              </div>
              <div className="flex items-center gap-3">
                <SignInButton mode="modal">
                  <button
                    type="button"
                    className="inline-flex h-10 items-center rounded-[12px] px-4 text-[14px] text-[#000000] transition-colors hover:bg-[#e6e6e6]"
                  >
                    Sign in
                  </button>
                </SignInButton>
                <SignUpButton mode="modal">
                  <button
                    type="button"
                    className="inline-flex h-10 items-center rounded-[12px] bg-[#000000] px-4 text-[14px] text-[#ffffff] transition-colors hover:bg-[#2e2e2e]"
                  >
                    Start workspace
                  </button>
                </SignUpButton>
              </div>
            </div>
          </header>

          <main className="mx-auto max-w-[1000px] px-6 py-[72px] sm:py-[96px]">
            <section className="pb-[48px]">
              <h1 className="max-w-[780px] text-[40px] sm:text-[54px] leading-[1.1] tracking-[-0.025em] text-[#000000]">
                Automatic capture, shared memory, and an AI-updated board.
              </h1>
              <p className="mt-[24px] max-w-[600px] text-[18px] leading-[30px] text-[#111111]">
                Built for headless cloud devboxes running Antigravity and Codex. Zero manual save calls required.
              </p>
              <div className="mt-[30px] flex flex-wrap items-center gap-[16px]">
                <SignUpButton mode="modal">
                  <button
                    type="button"
                    className="inline-flex h-12 items-center rounded-[14px] bg-[#b154f9] px-5 text-[16px] text-[#ffffff] hover:bg-[#8d31d3]"
                  >
                    Get started
                  </button>
                </SignUpButton>
                <SignInButton mode="modal">
                  <button
                    type="button"
                    className="inline-flex h-12 items-center rounded-[14px] bg-[#000000] px-5 text-[16px] text-[#ffffff] hover:bg-[#2e2e2e]"
                  >
                    Open workspace
                  </button>
                </SignInButton>
              </div>
            </section>
          </main>
        </div>
      </Show>
      <Show when="signed-in">
        <AuthenticatedWorkspace />
      </Show>
    </Suspense>
  );
}
