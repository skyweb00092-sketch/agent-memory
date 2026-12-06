'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { UserButton } from '@clerk/nextjs';
import {
  Activity,
  ArrowLeft,
  CheckCircle2,
  Circle,
  Clock,
  FolderGit2,
  Layers,
  Link2,
  OctagonAlert,
  Search,
  Terminal,
  Unplug,
} from 'lucide-react';
import type { ConfirmedCheckpointData } from '@/db/schema';

export interface WorkspaceProjectSummary {
  id: string;
  name: string;
  summary: string;
  repoUrl: string | null;
  localPathHint: string | null;
  whereYouStopped: string | null;
  whereYouStoppedAt: string | null;
  lastChange: string | null;
  nextStep: string | null;
  lastSource: string;
  lastActivityAt: string;
  captureCount: number;
  lastConfirmedCheckpoint: ConfirmedCheckpointData | null;
  nextCheckpointSeq: number;
}

export interface WorkspaceCaptureRow {
  id: string;
  sessionId: string;
  source: string;
  eventType: string;
  content: string;
  filePath: string | null;
  importance: number;
  createdAt: string;
}

export interface WorkspaceTask {
  id: string;
  projectId: string;
  identifier: string;
  title: string;
  status: string;
  priority: string;
  contextNotes: string[];
  unfinishedNotes: string[];
  approvalStatus: string;
  updatedAt: string;
}

export interface WorkspaceUpdateRow {
  id: number;
  updateId: string;
  projectId: string;
  taskId: string | null;
  kind: string;
  summary: string;
  details: string | null;
  unfinishedNotes: string | null;
  checkpointId: string;
  sequence: number;
  savedAt: string;
}

export interface WorkspaceConnectionRow {
  connectionId: string;
  userId: string;
  agentName: string;
  status: string;
  createdAt: string;
  revokedAt: string | null;
}

export interface WorkspaceDiagnosticRow {
  requestId: string;
  timestamp: string;
  operation: string;
  connectionId: string;
  status: string;
  durationMs: number;
  retentionNote: string;
}

export interface WorkspacePayload {
  projects: WorkspaceProjectSummary[];
  activeProject: WorkspaceProjectSummary | null;
  capturesByProject: Record<string, WorkspaceCaptureRow[]>;
  tasks: WorkspaceTask[];
  recentUpdates: WorkspaceUpdateRow[];
  connections: WorkspaceConnectionRow[];
  diagnostics: WorkspaceDiagnosticRow[];
  checkpointDisclaimer: string;
}

type NavTab = 'projects' | 'tasks' | 'connections' | 'diagnostics';

const STATUS_CYCLE: Record<string, 'todo' | 'in_progress' | 'done' | 'blocked'> = {
  todo: 'in_progress',
  in_progress: 'done',
  done: 'blocked',
  blocked: 'todo',
};

function formatSourceLabel(source: string): string {
  switch (source) {
    case 'claude_code':
      return 'Claude Code';
    case 'codex':
      return 'Codex';
    case 'git':
      return 'Git';
    default:
      return 'Manual';
  }
}

function formatEventTypeLabel(eventType: string): string {
  switch (eventType) {
    case 'file_edit':
      return 'File edit';
    case 'session_end':
      return 'Session end';
    case 'prompt':
      return 'Prompt';
    case 'command':
      return 'Command';
    case 'error':
      return 'Error';
    case 'commit':
      return 'Commit';
    case 'note':
      return 'Note';
    default:
      return eventType;
  }
}

function formatTimestamp(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function StatusGlyph({ status }: { status: string }) {
  if (status === 'done') {
    return <CheckCircle2 className="h-4 w-4 text-[#b154f9] shrink-0" />;
  }
  if (status === 'in_progress') {
    return <Clock className="h-4 w-4 text-[#635bff] shrink-0" />;
  }
  if (status === 'blocked') {
    return <OctagonAlert className="h-4 w-4 text-[#f22f46] shrink-0" />;
  }
  return <Circle className="h-4 w-4 text-[#666666] shrink-0" />;
}

export function WorkspaceShell({ initialData }: { initialData: WorkspacePayload }) {
  const [data, setData] = useState<WorkspacePayload>(initialData);
  const [tab, setTab] = useState<NavTab>('projects');
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(
    initialData.tasks[0]?.id ?? null
  );
  const [composerOpen, setComposerOpen] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newNote, setNewNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isInput =
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        target?.isContentEditable;

      if (e.key === '/' && !isInput) {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (e.key === 'Escape') {
        if (composerOpen) {
          setComposerOpen(false);
        } else if (selectedProjectId) {
          setSelectedProjectId(null);
        } else {
          searchRef.current?.blur();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [composerOpen, selectedProjectId]);

  const filteredProjects = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return data.projects;
    return data.projects.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        (p.repoUrl && p.repoUrl.toLowerCase().includes(q)) ||
        (p.whereYouStopped && p.whereYouStopped.toLowerCase().includes(q)) ||
        (p.lastChange && p.lastChange.toLowerCase().includes(q))
    );
  }, [data.projects, query]);

  const selectedProject = useMemo(
    () => data.projects.find((p) => p.id === selectedProjectId) ?? null,
    [data.projects, selectedProjectId]
  );

  const selectedProjectCaptures = useMemo(() => {
    if (!selectedProject) return [];
    const list = data.capturesByProject[selectedProject.id] ?? [];
    const q = query.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (c) =>
        c.content.toLowerCase().includes(q) ||
        (c.filePath && c.filePath.toLowerCase().includes(q)) ||
        c.eventType.toLowerCase().includes(q)
    );
  }, [data.capturesByProject, selectedProject, query]);

  const filteredTasks = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return data.tasks;
    return data.tasks.filter(
      (t) =>
        t.title.toLowerCase().includes(q) ||
        t.identifier.toLowerCase().includes(q) ||
        t.contextNotes.some((n) => n.toLowerCase().includes(q))
    );
  }, [data.tasks, query]);

  const selectedTask = useMemo(
    () => data.tasks.find((t) => t.id === selectedTaskId) ?? filteredTasks[0] ?? null,
    [data.tasks, filteredTasks, selectedTaskId]
  );

  async function refreshWorkspace() {
    const res = await fetch('/api/workspace', { cache: 'no-store' });
    if (res.ok) {
      const next = (await res.json()) as WorkspacePayload;
      setData(next);
    }
  }

  async function handleCreateTask(e: React.FormEvent) {
    e.preventDefault();
    const targetProjectId = selectedProject?.id ?? data.activeProject?.id;
    if (!targetProjectId || !newTitle.trim() || busy) return;
    setBusy(true);
    setStatusMessage(null);
    try {
      const res = await fetch('/api/workspace', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: targetProjectId,
          title: newTitle.trim(),
          initialNote: newNote.trim() || undefined,
        }),
      });
      if (res.ok) {
        const created = (await res.json()) as WorkspaceTask;
        setNewTitle('');
        setNewNote('');
        setComposerOpen(false);
        await refreshWorkspace();
        setSelectedTaskId(created.id);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleCycleStatus(task: WorkspaceTask) {
    const nextStatus = STATUS_CYCLE[task.status] ?? 'todo';
    setData((prev) => ({
      ...prev,
      tasks: prev.tasks.map((t) => (t.id === task.id ? { ...t, status: nextStatus } : t)),
    }));
    await fetch('/api/workspace', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ taskId: task.id, status: nextStatus }),
    });
    await refreshWorkspace();
  }

  async function handleApproveTask(taskId: string) {
    setBusy(true);
    try {
      const res = await fetch('/api/workspace', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId, approve: true }),
      });
      if (res.ok) {
        setStatusMessage('Approved agent-suggested task.');
        await refreshWorkspace();
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleRevokeConnection(connectionId: string) {
    setBusy(true);
    setStatusMessage(null);
    try {
      const res = await fetch('/api/connections', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ connectionId }),
      });
      if (res.ok) {
        setStatusMessage(
          `Revoked ${connectionId}. Subsequent requests from this collector or MCP client will be blocked.`
        );
        await refreshWorkspace();
      }
    } finally {
      setBusy(false);
    }
  }

  const activeConnections = data.connections.filter((c) => c.status === 'active').length;
  const originUrl =
    typeof window !== 'undefined'
      ? window.location.origin
      : 'https://agent-memory-jade.vercel.app';
  const mcpEndpointUrl = `${originUrl}/mcp`;

  return (
    <div className="min-h-screen w-full bg-[#f1f1f1] text-[#000000]">
      {/* Top Bar */}
      <header className="mx-auto flex w-full max-w-[999px] items-center justify-between px-[17.78px] pt-[24px] pb-[16px]">
        <div className="flex items-center gap-[12px]">
          <button
            type="button"
            onClick={() => {
              setTab('projects');
              setSelectedProjectId(null);
            }}
            className="flex items-center gap-[10px] text-left"
          >
            <span
              className="inline-flex h-8 w-8 items-center justify-center rounded-[10px] text-[12px] font-medium text-white"
              style={{ background: 'linear-gradient(90deg, #8300e9, #b154f9)' }}
            >
              AM
            </span>
            <span className="text-[20px] leading-[26px] font-medium text-[#000000]">
              Agent Memory
            </span>
          </button>
          <span className="hidden sm:inline text-[13px] text-[#555555]">
            Automatic Capture
          </span>
        </div>

        <div className="flex items-center gap-[10px]">
          <button
            type="button"
            onClick={() => void refreshWorkspace()}
            className="inline-flex h-10 items-center rounded-[12px] border border-[#d6d6d6] bg-[#ffffff] px-3.5 text-[14px] text-[#111111] transition-colors hover:bg-[#e6e6e6]"
          >
            Refresh
          </button>
          <div className="flex h-10 items-center rounded-[12px] bg-[#ffffff] px-2.5">
            <UserButton />
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="mx-auto flex w-full max-w-[999px] flex-col gap-[24px] px-[17.78px] pb-[64px]">
        {/* Navigation & Summary Header */}
        <section className="rounded-[14px] bg-[#ffffff] p-[24px]">
          <div className="flex flex-wrap items-center justify-between gap-[16px]">
            <div>
              <h1 className="text-[26px] leading-[34px] font-medium tracking-[-0.01em] text-[#000000]">
                {selectedProject ? selectedProject.name : 'All Projects'}
              </h1>
              <p className="mt-1 text-[15px] leading-[22px] text-[#555555]">
                {selectedProject
                  ? 'Recent redacted captures timeline & checkpoint state'
                  : 'Rule-based "Where you stopped" state captured from Claude Code hooks, Codex sessions, and git.'}
              </p>
            </div>
            <div className="text-right text-[13px] text-[#555555] tabular-nums">
              <div>{data.projects.length} tracked {data.projects.length === 1 ? 'project' : 'projects'}</div>
              <div>{activeConnections} active {activeConnections === 1 ? 'connection' : 'connections'}</div>
            </div>
          </div>

          <div className="mt-[20px] flex flex-wrap items-center gap-[8px] border-t border-black/8 pt-[16px]">
            <button
              type="button"
              onClick={() => {
                setTab('projects');
                setSelectedProjectId(null);
              }}
              className={`inline-flex items-center gap-[8px] rounded-full px-4 py-2 text-[14px] font-medium transition-colors ${
                tab === 'projects'
                  ? 'bg-[#000000] text-[#ffffff]'
                  : 'bg-transparent text-[#2e2e2e] hover:bg-[#f1f1f1]'
              }`}
            >
              <FolderGit2 className="h-4 w-4" />
              Projects ({data.projects.length})
            </button>

            <button
              type="button"
              onClick={() => setTab('tasks')}
              className={`inline-flex items-center gap-[8px] rounded-full px-4 py-2 text-[14px] font-medium transition-colors ${
                tab === 'tasks'
                  ? 'bg-[#000000] text-[#ffffff]'
                  : 'bg-transparent text-[#2e2e2e] hover:bg-[#f1f1f1]'
              }`}
            >
              <Layers className="h-4 w-4" />
              Tasks & Checkpoints ({data.tasks.length + data.recentUpdates.length})
            </button>

            <button
              type="button"
              onClick={() => setTab('connections')}
              className={`inline-flex items-center gap-[8px] rounded-full px-4 py-2 text-[14px] font-medium transition-colors ${
                tab === 'connections'
                  ? 'bg-[#000000] text-[#ffffff]'
                  : 'bg-transparent text-[#2e2e2e] hover:bg-[#f1f1f1]'
              }`}
            >
              <Link2 className="h-4 w-4" />
              Connections ({activeConnections})
            </button>

            <button
              type="button"
              onClick={() => setTab('diagnostics')}
              className={`inline-flex items-center gap-[8px] rounded-full px-4 py-2 text-[14px] font-medium transition-colors ${
                tab === 'diagnostics'
                  ? 'bg-[#000000] text-[#ffffff]'
                  : 'bg-transparent text-[#2e2e2e] hover:bg-[#f1f1f1]'
              }`}
            >
              <Activity className="h-4 w-4" />
              Diagnostics ({data.diagnostics.length})
            </button>
          </div>
        </section>

        {statusMessage && (
          <div className="rounded-[14px] bg-[#f0ddff] px-[20px] py-[14px] text-[14px] leading-[20px] text-[#2a0050]">
            {statusMessage}
          </div>
        )}

        {/* Projects & Captures Timeline */}
        {tab === 'projects' && (
          <>
            {data.projects.length === 0 ? (
              <section className="rounded-[14px] bg-[#ffffff] p-[28px]">
                <h2 className="text-[20px] leading-[28px] font-medium text-[#000000]">
                  Set up automatic capture on your laptop
                </h2>
                <p className="mt-2 max-w-[680px] text-[15px] leading-[23px] text-[#2e2e2e]">
                  No projects have been captured yet. Install the local collector helper once and
                  Agent Memory will automatically capture Claude Code hooks, Codex sessions, and git
                  commits while blanking all secrets locally before upload.
                </p>

                <div className="mt-6 flex flex-col gap-4 border-t border-black/8 pt-6">
                  <div>
                    <div className="text-[13px] font-medium text-[#555555]">
                      1. Initialize collector & install Claude Code hooks
                    </div>
                    <pre className="mt-1.5 overflow-x-auto rounded-[10px] bg-[#f7f7f7] p-3 font-mono text-[13px] text-[#111111]">
                      npx agent-memory-collector init --server-url {originUrl}
                    </pre>
                  </div>

                  <div>
                    <div className="text-[13px] font-medium text-[#555555]">
                      2. Verify local collector & run a sync anytime
                    </div>
                    <pre className="mt-1.5 overflow-x-auto rounded-[10px] bg-[#f7f7f7] p-3 font-mono text-[13px] text-[#111111]">
                      npx agent-memory-collector status && npx agent-memory-collector sync
                    </pre>
                  </div>

                  <div>
                    <div className="text-[13px] font-medium text-[#555555]">
                      3. Connect any AI tool via MCP (Clerk OAuth 2.1)
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 rounded-[10px] bg-[#f7f7f7] p-3">
                      <code className="font-mono text-[13px] text-[#111111] break-all">
                        {mcpEndpointUrl}
                      </code>
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard?.writeText(mcpEndpointUrl);
                          setStatusMessage(`Copied ${mcpEndpointUrl}`);
                        }}
                        className="rounded-[10px] border border-[#b154f9] px-3 py-1.5 text-[13px] text-[#000000] hover:bg-[#b154f9]/10"
                      >
                        Copy MCP URL
                      </button>
                    </div>
                  </div>
                </div>
              </section>
            ) : selectedProject ? (
              /* Project Captures Timeline View */
              <section className="flex flex-col gap-[16px]">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => setSelectedProjectId(null)}
                    className="inline-flex items-center gap-2 rounded-[12px] bg-[#ffffff] px-4 py-2.5 text-[14px] font-medium text-[#000000] hover:bg-[#e6e6e6]"
                  >
                    <ArrowLeft className="h-4 w-4" />
                    Back to all projects
                  </button>

                  <div className="relative flex-1 min-w-[220px] max-w-[360px]">
                    <Search className="pointer-events-none absolute left-3.5 top-3 h-4 w-4 text-[#666666]" />
                    <input
                      ref={searchRef}
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder="Filter project captures (/)"
                      className="h-10 w-full rounded-[11px] bg-[#ffffff] pl-10 pr-4 text-[14px] text-[#000000] placeholder-[#666666] outline-none focus:ring-2 focus:ring-[#b154f9]"
                    />
                  </div>
                </div>

                {/* Selected Project Summary Card */}
                <div className="rounded-[14px] bg-[#ffffff] p-[24px]">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="text-[13px] font-medium text-[#555555]">
                      Where you stopped
                    </span>
                    <span className="text-[13px] text-[#555555] tabular-nums">
                      {formatSourceLabel(selectedProject.lastSource)} ·{' '}
                      {formatTimestamp(selectedProject.whereYouStoppedAt ?? selectedProject.lastActivityAt)}
                    </span>
                  </div>
                  <p className="mt-2 text-[16px] leading-[25px] text-[#000000]">
                    {selectedProject.whereYouStopped ??
                      'Session in progress — summary updates when the session ends or goes idle for 15 minutes.'}
                  </p>
                  <div className="mt-4 grid grid-cols-1 gap-3 border-t border-black/8 pt-4 sm:grid-cols-2 text-[14px]">
                    <div>
                      <span className="text-[#555555]">Last change: </span>
                      <span className="text-[#111111]">
                        {selectedProject.lastChange ?? 'No edits or commits recorded yet.'}
                      </span>
                    </div>
                    <div>
                      <span className="text-[#555555]">Next step: </span>
                      <span className="text-[#111111]">
                        {selectedProject.nextStep ?? 'Continue in your coding agent.'}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Timeline List */}
                <div className="rounded-[14px] bg-[#ffffff] p-[24px]">
                  <div className="mb-4 flex items-center justify-between">
                    <h2 className="text-[18px] leading-[24px] font-medium text-[#000000]">
                      Captures timeline ({selectedProjectCaptures.length})
                    </h2>
                    {selectedProject.repoUrl && (
                      <span className="font-mono text-[12px] text-[#555555]">
                        {selectedProject.repoUrl}
                      </span>
                    )}
                  </div>

                  {selectedProjectCaptures.length === 0 ? (
                    <p className="text-[14px] text-[#555555]">No captures recorded yet.</p>
                  ) : (
                    <div className="divide-y divide-black/8">
                      {selectedProjectCaptures.map((cap) => (
                        <div key={cap.id} className="py-3.5 first:pt-0 last:pb-0">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-[#555555]">
                            <div className="flex items-center gap-2 font-mono">
                              <span
                                className={
                                  cap.eventType === 'error'
                                    ? 'text-[#f22f46] font-medium'
                                    : cap.eventType === 'file_edit'
                                      ? 'text-[#8d31d3] font-medium'
                                      : 'text-[#111111] font-medium'
                                }
                              >
                                {formatEventTypeLabel(cap.eventType)}
                              </span>
                              <span>·</span>
                              <span>{formatSourceLabel(cap.source)}</span>
                              {cap.filePath && (
                                <>
                                  <span>·</span>
                                  <span className="text-[#000000]">{cap.filePath}</span>
                                </>
                              )}
                            </div>
                            <span className="tabular-nums">{formatTimestamp(cap.createdAt)}</span>
                          </div>
                          <p className="mt-1.5 text-[14px] leading-[21px] text-[#111111] whitespace-pre-wrap break-words">
                            {cap.content}
                          </p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </section>
            ) : (
              /* All-Projects Grid View */
              <section className="flex flex-col gap-[16px]">
                <div className="relative flex items-center">
                  <Search className="pointer-events-none absolute left-4 h-4 w-4 text-[#666666]" />
                  <input
                    ref={searchRef}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Filter projects or summaries (press /)"
                    className="h-11 w-full rounded-[11px] bg-[#ffffff] pl-11 pr-4 text-[15px] text-[#000000] placeholder-[#666666] outline-none focus:ring-2 focus:ring-[#b154f9]"
                  />
                </div>

                <div className="grid grid-cols-1 gap-[16px] md:grid-cols-2">
                  {filteredProjects.map((proj) => (
                    <button
                      key={proj.id}
                      type="button"
                      onClick={() => setSelectedProjectId(proj.id)}
                      className="flex flex-col justify-between rounded-[14px] bg-[#ffffff] p-[22px] text-left transition-colors hover:bg-[#fafafa] focus:outline-none focus:ring-2 focus:ring-[#b154f9]"
                    >
                      <div>
                        <div className="flex items-start justify-between gap-3">
                          <h2 className="text-[19px] leading-[25px] font-medium text-[#000000]">
                            {proj.name}
                          </h2>
                          <span className="shrink-0 text-[12px] text-[#555555] tabular-nums">
                            {formatSourceLabel(proj.lastSource)} ·{' '}
                            {formatTimestamp(proj.lastActivityAt)}
                          </span>
                        </div>

                        {(proj.repoUrl || proj.localPathHint) && (
                          <div className="mt-1 truncate font-mono text-[12px] text-[#555555]">
                            {proj.repoUrl ?? proj.localPathHint}
                          </div>
                        )}

                        <div className="mt-4">
                          <div className="flex items-center justify-between text-[12px] text-[#555555]">
                            <span>Where you stopped</span>
                            {proj.whereYouStoppedAt && (
                              <span className="tabular-nums">
                                {formatTimestamp(proj.whereYouStoppedAt)}
                              </span>
                            )}
                          </div>
                          <p className="mt-1 text-[14px] leading-[21px] text-[#111111]">
                            {proj.whereYouStopped ??
                              'Active session — summary writes on session end or 15 min idle.'}
                          </p>
                        </div>
                      </div>

                      <div className="mt-4 flex flex-col gap-1.5 border-t border-black/8 pt-3 text-[13px] leading-[19px]">
                        <div className="truncate">
                          <span className="text-[#555555]">Last change: </span>
                          <span className="text-[#111111]">
                            {proj.lastChange ?? 'No recent changes'}
                          </span>
                        </div>
                        <div className="truncate">
                          <span className="text-[#555555]">Next step: </span>
                          <span className="text-[#111111]">
                            {proj.nextStep ?? 'Open timeline'}
                          </span>
                        </div>
                        <div className="mt-1 flex items-center justify-between text-[12px] text-[#8d31d3]">
                          <span>View {proj.captureCount} captures</span>
                          <span>→</span>
                        </div>
                      </div>
                    </button>
                  ))}
                </div>
              </section>
            )}
          </>
        )}

        {/* Optional Tasks & Checkpoints Tab */}
        {tab === 'tasks' && (
          <div className="grid grid-cols-1 gap-[24px] lg:grid-cols-12">
            <div className="flex flex-col gap-[16px] lg:col-span-7">
              <div className="flex items-center justify-between">
                <h2 className="text-[18px] font-medium">Optional Tasks & Manual Checkpoints</h2>
                {data.activeProject && (
                  <button
                    type="button"
                    onClick={() => setComposerOpen((v) => !v)}
                    className="rounded-[12px] bg-[#b154f9] px-3.5 py-2 text-[14px] font-medium text-[#ffffff] hover:bg-[#8d31d3]"
                  >
                    New task
                  </button>
                )}
              </div>

              {composerOpen && (
                <form
                  onSubmit={handleCreateTask}
                  className="flex flex-col gap-[12px] rounded-[14px] bg-[#ffffff] p-[20px]"
                >
                  <input
                    autoFocus
                    value={newTitle}
                    onChange={(e) => setNewTitle(e.target.value)}
                    placeholder="Task title"
                    className="h-11 w-full rounded-[11px] bg-[#f7f7f7] px-4 text-[15px] text-[#000000] placeholder-[#666666] outline-none focus:ring-2 focus:ring-[#b154f9]"
                  />
                  <input
                    value={newNote}
                    onChange={(e) => setNewNote(e.target.value)}
                    placeholder="Initial context note (optional)"
                    className="h-11 w-full rounded-[11px] bg-[#f7f7f7] px-4 text-[15px] text-[#000000] placeholder-[#666666] outline-none focus:ring-2 focus:ring-[#b154f9]"
                  />
                  <div className="flex items-center justify-end gap-[10px]">
                    <button
                      type="button"
                      onClick={() => setComposerOpen(false)}
                      className="rounded-[12px] border border-[#b154f9] px-4 py-2 text-[14px] text-[#000000]"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={busy || !newTitle.trim()}
                      className="rounded-[12px] bg-[#000000] px-4 py-2 text-[14px] text-[#ffffff] disabled:opacity-50"
                    >
                      Save task
                    </button>
                  </div>
                </form>
              )}

              <div className="flex flex-col gap-[8px] rounded-[14px] bg-[#ffffff] p-[16px]">
                {filteredTasks.map((task) => {
                  const isSelected = selectedTask?.id === task.id;
                  return (
                    <div
                      key={task.id}
                      onClick={() => setSelectedTaskId(task.id)}
                      className={`flex cursor-pointer items-center gap-[12px] rounded-[11px] p-[12px] transition-colors ${
                        isSelected
                          ? 'bg-[#e6e6e6] text-[#111111]'
                          : 'bg-transparent text-[#000000] hover:bg-[#e6e6e6]'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleCycleStatus(task);
                        }}
                        title="Cycle status"
                        className="rounded-[8px] p-1 hover:bg-[#ffffff]"
                      >
                        <StatusGlyph status={task.status} />
                      </button>
                      <span className="w-16 shrink-0 font-mono text-[12px] text-[#555555]">
                        {task.identifier}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-[15px]">{task.title}</span>
                      {task.approvalStatus === 'pending_approval' && (
                        <span className="rounded-full bg-[#f0ddff] px-2.5 py-0.5 text-[12px] text-[#2a0050]">
                          pending
                        </span>
                      )}
                      <span className="text-[12px] text-[#555555]">{task.status}</span>
                    </div>
                  );
                })}
                {filteredTasks.length === 0 && (
                  <div className="p-[12px] text-[14px] text-[#555555]">
                    No manual tasks yet. Automatic captures and summaries are your primary memory source.
                  </div>
                )}
              </div>

              {data.recentUpdates.length > 0 && (
                <div className="flex flex-col gap-[10px] rounded-[14px] bg-[#ffffff] p-[20px]">
                  <div className="text-[15px] font-medium text-[#000000]">
                    Optional checkpoint ledger
                  </div>
                  {data.recentUpdates.map((u) => (
                    <div
                      key={u.updateId}
                      className="flex flex-wrap items-center justify-between gap-[8px] border-t border-black/8 pt-2.5 text-[13px]"
                    >
                      <span className="font-mono text-[#03363d]">{u.checkpointId}</span>
                      <span className="flex-1 truncate text-[#111111]">{u.summary}</span>
                      <span className="font-mono text-[12px] text-[#555555]">{u.kind}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="lg:col-span-5">
              {selectedTask ? (
                <div className="flex flex-col gap-[16px] rounded-[14px] bg-[#ffffff] p-[24px]">
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-[12px] text-[#555555]">
                      {selectedTask.identifier}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleCycleStatus(selectedTask)}
                      className="inline-flex items-center gap-[6px] rounded-full bg-[#99e1f4] px-3 py-1 text-[12px] text-[#03363d]"
                    >
                      <StatusGlyph status={selectedTask.status} />
                      {selectedTask.status}
                    </button>
                  </div>
                  <h3 className="text-[18px] font-medium">{selectedTask.title}</h3>
                  {selectedTask.approvalStatus === 'pending_approval' && (
                    <div className="flex items-center justify-between gap-2 rounded-[10px] bg-[#f0ddff] p-3">
                      <span className="text-[13px] text-[#2a0050]">
                        Suggested by an agent (awaiting approval)
                      </span>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleApproveTask(selectedTask.id)}
                        className="rounded-[10px] bg-[#b154f9] px-3 py-1 text-[12px] text-[#ffffff]"
                      >
                        Approve
                      </button>
                    </div>
                  )}
                  <div className="text-[13px] text-[#555555]">
                    {selectedTask.contextNotes.length === 0
                      ? 'No manual context notes.'
                      : selectedTask.contextNotes.join('\n')}
                  </div>
                </div>
              ) : (
                <div className="rounded-[14px] bg-[#ffffff] p-[24px] text-[14px] text-[#555555]">
                  Select a task to inspect details.
                </div>
              )}
            </div>
          </div>
        )}

        {/* Connections View */}
        {tab === 'connections' && (
          <div className="flex flex-col gap-[24px]">
            <section className="flex flex-col gap-[12px] rounded-[14px] bg-[#ffffff] p-[24px]">
              <h2 className="text-[18px] font-medium text-[#000000]">
                Connect AI tools & local collector
              </h2>
              <p className="text-[14px] leading-[21px] text-[#555555]">
                Connect any MCP client via Clerk OAuth 2.1 or link your laptop collector CLI.
              </p>
              <div className="flex flex-wrap items-center justify-between gap-[12px] rounded-[11px] bg-[#f7f7f7] p-[12px]">
                <code className="font-mono text-[13px] text-[#000000] break-all">
                  {mcpEndpointUrl}
                </code>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard?.writeText(mcpEndpointUrl);
                    setStatusMessage(`Copied ${mcpEndpointUrl}`);
                  }}
                  className="rounded-[10px] border border-[#b154f9] px-3.5 py-1.5 text-[13px] text-[#000000] hover:bg-[#b154f9]/10"
                >
                  Copy MCP URL
                </button>
              </div>
              <pre className="overflow-x-auto rounded-[11px] bg-[#f7f7f7] p-[12px] font-mono text-[13px] text-[#111111]">
                npx agent-memory-collector init --server-url {originUrl}
              </pre>
            </section>

            <section className="flex flex-col gap-[12px] rounded-[14px] bg-[#ffffff] p-[24px]">
              <h2 className="text-[18px] font-medium text-[#000000]">
                Connected helpers & MCP clients
              </h2>
              <p className="text-[14px] text-[#555555]">
                Disconnecting a connection blocks future capture uploads and MCP tool calls immediately.
              </p>
              {data.connections.map((conn) => (
                <div
                  key={conn.connectionId}
                  className="flex flex-wrap items-center justify-between gap-[16px] border-t border-black/8 pt-3"
                >
                  <div className="flex items-center gap-[12px]">
                    <Terminal className="h-4 w-4 text-[#111111]" />
                    <div>
                      <div className="text-[15px] font-medium text-[#000000]">{conn.agentName}</div>
                      <div className="font-mono text-[12px] text-[#555555] tabular-nums">
                        {conn.connectionId} · {formatTimestamp(conn.createdAt)}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-[12px]">
                    <span
                      className={`rounded-full px-3 py-1 text-[12px] ${
                        conn.status === 'active'
                          ? 'bg-[#99e1f4] text-[#03363d]'
                          : 'bg-[#e1e1e1] text-[#2e2e2e]'
                      }`}
                    >
                      {conn.status}
                    </span>
                    {conn.status === 'active' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleRevokeConnection(conn.connectionId)}
                        className="inline-flex items-center gap-[6px] rounded-[10px] border border-[#b154f9] px-3.5 py-1.5 text-[13px] text-[#000000] hover:bg-[#b154f9]/10 disabled:opacity-50"
                      >
                        <Unplug className="h-3.5 w-3.5" />
                        Revoke
                      </button>
                    )}
                  </div>
                </div>
              ))}
              {data.connections.length === 0 && (
                <p className="text-[14px] text-[#555555]">
                  No connected agents registered for this account yet.
                </p>
              )}
            </section>
          </div>
        )}

        {/* Privacy-Safe Diagnostics View */}
        {tab === 'diagnostics' && (
          <section className="flex flex-col gap-[12px] rounded-[14px] bg-[#ffffff] p-[24px]">
            <p className="text-[14px] text-[#555555]">
              Privacy-safe audit log: records only request IDs, allowlisted operations, connection
              IDs, and safe status codes — never captured prompts, diffs, or payloads.
            </p>
            {data.diagnostics.map((log) => (
              <div
                key={log.requestId}
                className="flex flex-wrap items-center justify-between gap-[12px] border-t border-black/8 pt-2.5 font-mono text-[12px]"
              >
                <span className="text-[#555555]">{log.requestId.slice(0, 8)}</span>
                <span className="flex-1 text-[#000000]">{log.operation}</span>
                <span className="text-[#555555]">{log.connectionId}</span>
                <span className="rounded-full bg-[#e1e1e1] px-2.5 py-0.5 text-[#171717]">
                  {log.status}
                </span>
                <span className="text-[#555555] tabular-nums">{log.durationMs}ms</span>
              </div>
            ))}
            {data.diagnostics.length === 0 && (
              <p className="text-[14px] text-[#555555]">No diagnostic entries recorded yet.</p>
            )}
          </section>
        )}
      </main>
    </div>
  );
}
