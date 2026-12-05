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
    activeProject: {
      id: raw.activeProject.id,
      name: raw.activeProject.name,
      summary: raw.activeProject.summary,
      lastConfirmedCheckpoint: raw.activeProject.lastConfirmedCheckpoint ?? null,
      nextCheckpointSeq: raw.activeProject.nextCheckpointSeq,
    },
    tasks: raw.tasks.map((t) => ({
      id: t.id,
      projectId: t.projectId,
      identifier: t.identifier,
      title: t.title,
      status: t.status,
      priority: t.priority,
      contextNotes: t.contextNotes,
      unfinishedNotes: t.unfinishedNotes,
      approvalStatus: t.approvalStatus,
      updatedAt: t.updatedAt.toISOString(),
    })),
    recentUpdates: raw.recentUpdates.map((u) => ({
      id: u.id,
      updateId: u.updateId,
      projectId: u.projectId,
      taskId: u.taskId,
      kind: u.kind,
      summary: u.summary,
      details: u.details,
      unfinishedNotes: u.unfinishedNotes,
      checkpointId: u.checkpointId,
      sequence: u.sequence,
      savedAt: u.savedAt.toISOString(),
    })),
    connections: raw.connections.map((c) => ({
      connectionId: c.connectionId,
      userId: c.userId,
      agentName: c.agentName,
      status: c.status,
      createdAt: c.createdAt.toISOString(),
      revokedAt: c.revokedAt ? c.revokedAt.toISOString() : null,
    })),
    diagnostics: raw.diagnostics.map((d) => ({
      requestId: d.requestId,
      timestamp: d.timestamp.toISOString(),
      operation: d.operation,
      connectionId: d.connectionId,
      status: d.status,
      durationMs: d.durationMs,
      retentionNote: d.retentionNote,
    })),
    checkpointDisclaimer: raw.checkpointDisclaimer,
  };

  return <WorkspaceShell initialData={payload} />;
}

export default function HomePage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center bg-[#f1f1f1] text-[16px] tracking-[0.02em] text-[#555555]">
          Loading workspace...
        </div>
      }
    >
      <Show when="signed-out">
        <div className="min-h-screen bg-[#f1f1f1] text-[#000000]">
          <header className="mx-auto flex w-full max-w-[999px] items-center justify-between px-[17.78px] py-[24px]">
            <div className="flex items-center gap-[8px]">
              <span
                className="inline-flex h-8 w-8 items-center justify-center rounded-[10px] text-[12px] tracking-[0.01em] text-white"
                style={{ background: 'linear-gradient(90deg, #8300e9, #b154f9)' }}
              >
                AM
              </span>
              <span className="text-[20px] leading-[26px] text-[#000000]">Agent Memory</span>
            </div>

            <SignInButton mode="modal">
              <button
                type="button"
                className="inline-flex h-12 items-center rounded-[14px] border border-[#b154f9] bg-transparent px-4 text-[16px] tracking-[0.01em] text-[#000000] transition-colors duration-300 ease-[cubic-bezier(0.25,0.46,0.45,0.94)] hover:bg-[#b154f9]/10"
              >
                Sign in
              </button>
            </SignInButton>
          </header>

          <main className="mx-auto flex w-full max-w-[999px] flex-col gap-[30px] px-[17.78px] pt-[32px] pb-[64px]">
            <section className="max-w-[740px]">
              <h1 className="text-[44.4444px] sm:text-[56.8889px] leading-[1.1] tracking-[-0.01em] text-[#000000]">
                Keep agent memory reliable across every session.
              </h1>
              <p className="mt-[24px] max-w-[600px] text-[20px] leading-[34px] tracking-[0.02em] text-[#111111]">
                Your workspace context should persist cleanly, not vanish when an agent stops
                mid-run.
              </p>
              <div className="mt-[30px] flex flex-wrap items-center gap-[16px]">
                <SignUpButton mode="modal">
                  <button
                    type="button"
                    className="inline-flex h-12 items-center rounded-[14px] bg-[#b154f9] px-5 text-[16px] tracking-[0.01em] text-[#111111] transition-colors duration-300 ease-[cubic-bezier(0.25,0.46,0.45,0.94)] hover:bg-[#8d31d3] hover:text-[#ffffff]"
                  >
                    Get started
                  </button>
                </SignUpButton>
                <SignInButton mode="modal">
                  <button
                    type="button"
                    className="inline-flex h-12 items-center rounded-[14px] bg-[#000000] px-5 text-[16px] tracking-[0.01em] text-[#ffffff] transition-colors duration-300 ease-[cubic-bezier(0.25,0.46,0.45,0.94)] hover:bg-[#2e2e2e]"
                  >
                    Open workspace
                  </button>
                </SignInButton>
              </div>
            </section>

            <section className="grid grid-cols-1 gap-[16px] sm:grid-cols-3 pt-[16px]">
              <div className="rounded-[14px] bg-[#ffffff] p-[24px] transition-colors duration-200 hover:bg-[#e6e6e6]">
                <span className="rounded-full bg-[#99e1f4] px-3 py-1 text-[12px] leading-[15.6px] tracking-[0.01em] text-[#03363d]">
                  Neon Postgres
                </span>
                <h2 className="mt-[16px] text-[20px] leading-[26px] text-[#000000]">
                  Atomic checkpoints
                </h2>
                <p className="mt-[8px] text-[16px] leading-[20.8px] tracking-[0.02em] text-[#2e2e2e]">
                  Every milestone update commits with duplicate protection and status lookup.
                </p>
              </div>

              <div className="rounded-[14px] bg-[#ffffff] p-[24px] transition-colors duration-200 hover:bg-[#e6e6e6]">
                <span className="rounded-full bg-[#f0ddff] px-3 py-1 text-[12px] leading-[15.6px] tracking-[0.01em] text-[#2a0050]">
                  Clerk Auth
                </span>
                <h2 className="mt-[16px] text-[20px] leading-[26px] text-[#000000]">
                  Revocable connections
                </h2>
                <p className="mt-[8px] text-[16px] leading-[20.8px] tracking-[0.02em] text-[#2e2e2e]">
                  Connect coding agents without copyable keys and disconnect any client anytime.
                </p>
              </div>

              <div className="rounded-[14px] bg-[#ffffff] p-[24px] transition-colors duration-200 hover:bg-[#e6e6e6]">
                <span className="rounded-full bg-[#e1e1e1] px-3 py-1 text-[12px] leading-[15.6px] tracking-[0.01em] text-[#171717]">
                  Diagnostics
                </span>
                <h2 className="mt-[16px] text-[20px] leading-[26px] text-[#000000]">
                  Zero payload logs
                </h2>
                <p className="mt-[8px] text-[16px] leading-[20.8px] tracking-[0.02em] text-[#2e2e2e]">
                  Server diagnostics record request IDs and status codes without storing user data.
                </p>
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
