'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { UserButton } from '@clerk/nextjs';
import {
  Activity,
  CheckCircle2,
  Circle,
  Clock,
  Layers,
  Link2,
  OctagonAlert,
  Plus,
  Search,
  ShieldCheck,
  Terminal,
  Unplug,
} from 'lucide-react';
import type { ConfirmedCheckpointData } from '@/db/schema';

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
  activeProject: {
    id: string;
    name: string;
    summary: string;
    lastConfirmedCheckpoint: ConfirmedCheckpointData | null;
    nextCheckpointSeq: number;
  };
  tasks: WorkspaceTask[];
  recentUpdates: WorkspaceUpdateRow[];
  connections: WorkspaceConnectionRow[];
  diagnostics: WorkspaceDiagnosticRow[];
  checkpointDisclaimer: string;
}

type NavTab = 'tasks' | 'checkpoints' | 'connections' | 'diagnostics';

const STATUS_CYCLE: Record<string, 'todo' | 'in_progress' | 'done' | 'blocked'> = {
  todo: 'in_progress',
  in_progress: 'done',
  done: 'blocked',
  blocked: 'todo',
};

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
  const [tab, setTab] = useState<NavTab>('tasks');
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
      } else if (e.key === 'c' && !isInput) {
        e.preventDefault();
        setTab('tasks');
        setComposerOpen(true);
      } else if (e.key === 'Escape') {
        setComposerOpen(false);
        searchRef.current?.blur();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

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
    if (!newTitle.trim() || busy) return;
    setBusy(true);
    setStatusMessage(null);
    try {
      const res = await fetch('/api/workspace', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: data.activeProject.id,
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
        setStatusMessage(`Disconnected ${connectionId}. Future MCP requests from this agent will fail.`);
        await refreshWorkspace();
      }
    } finally {
      setBusy(false);
    }
  }

  const activeConnections = data.connections.filter((c) => c.status === 'active').length;
  const lastChk = data.activeProject.lastConfirmedCheckpoint;
  const mcpEndpointUrl =
    typeof window !== 'undefined'
      ? `${window.location.origin}/mcp`
      : 'https://agent-memory-jade.vercel.app/mcp';

  return (
    <div className="min-h-screen w-full bg-[#f1f1f1] text-[#000000]">
      {/* Top Navigation Shell */}
      <header className="mx-auto flex w-full max-w-[999px] items-center justify-between px-[17.78px] pt-[24px] pb-[16px]">
        <div className="flex items-center gap-[16px]">
          <div className="flex items-center gap-[8px]">
            <span
              className="inline-flex h-8 w-8 items-center justify-center rounded-[10px] text-[12px] tracking-[0.01em] text-white"
              style={{ background: 'linear-gradient(90deg, #8300e9, #b154f9)' }}
            >
              AM
            </span>
            <span className="text-[20px] leading-[26px] text-[#000000]">Agent Memory</span>
          </div>
          <span className="rounded-full bg-[#99e1f4] px-3 py-1 text-[12px] leading-[15.6px] tracking-[0.01em] text-[#03363d]">
            Neon Postgres
          </span>
        </div>

        <div className="flex items-center gap-[10px]">
          <button
            type="button"
            onClick={() => {
              setTab('tasks');
              setComposerOpen((v) => !v);
            }}
            className="inline-flex h-12 items-center gap-[8px] rounded-[14px] bg-[#b154f9] px-4 text-[16px] tracking-[0.01em] text-[#ffffff] transition-colors duration-300 ease-[cubic-bezier(0.25,0.46,0.45,0.94)] hover:bg-[#8d31d3]"
          >
            <Plus className="h-4 w-4" />
            New task
          </button>
          <div className="flex h-12 items-center rounded-[14px] bg-[#ffffff] px-3">
            <UserButton />
          </div>
        </div>
      </header>

      {/* Main Centered Container (999px max-width) */}
      <main className="mx-auto flex w-full max-w-[999px] flex-col gap-[30px] px-[17.78px] pb-[64px]">
        {/* Project Header Block */}
        <section className="rounded-[14px] bg-[#ffffff] p-[24px]">
          <div className="flex flex-wrap items-start justify-between gap-[16px]">
            <div className="max-w-[640px]">
              <h1 className="text-[28.4444px] leading-[36.9778px] tracking-[-0.01em] text-[#000000]">
                {data.activeProject.name}
              </h1>
              <p className="mt-[8px] text-[16px] leading-[20.8px] tracking-[0.02em] text-[#2e2e2e]">
                {data.activeProject.summary}
              </p>
            </div>
            <div className="flex flex-col items-end gap-[8px]">
              <span className="rounded-full bg-[#f0ddff] px-3 py-1 text-[12px] leading-[15.6px] tracking-[0.01em] text-[#2a0050]">
                {lastChk ? `Checkpoint ${lastChk.checkpointId}` : 'No checkpoint yet'}
              </span>
              <span className="text-[12px] leading-[15.6px] tracking-[0.01em] text-[#555555]">
                {activeConnections} active agent {activeConnections === 1 ? 'connection' : 'connections'}
              </span>
            </div>
          </div>

          {/* Pill Navigation Tabs */}
          <div className="mt-[24px] flex flex-wrap items-center gap-[10px]">
            <button
              type="button"
              onClick={() => setTab('tasks')}
              className={`inline-flex items-center gap-[8px] rounded-full px-4 py-2 text-[16px] tracking-[0.01em] transition-colors duration-300 ${
                tab === 'tasks'
                  ? 'bg-[#000000] text-[#ffffff]'
                  : 'bg-transparent text-[#000000] hover:bg-[#e6e6e6]'
              }`}
            >
              <Layers className="h-4 w-4" />
              Tasks ({data.tasks.length})
            </button>

            <button
              type="button"
              onClick={() => setTab('checkpoints')}
              className={`inline-flex items-center gap-[8px] rounded-full px-4 py-2 text-[16px] tracking-[0.01em] transition-colors duration-300 ${
                tab === 'checkpoints'
                  ? 'bg-[#000000] text-[#ffffff]'
                  : 'bg-transparent text-[#000000] hover:bg-[#e6e6e6]'
              }`}
            >
              <ShieldCheck className="h-4 w-4" />
              Checkpoints ({data.recentUpdates.length})
            </button>

            <button
              type="button"
              onClick={() => setTab('connections')}
              className={`inline-flex items-center gap-[8px] rounded-full px-4 py-2 text-[16px] tracking-[0.01em] transition-colors duration-300 ${
                tab === 'connections'
                  ? 'bg-[#000000] text-[#ffffff]'
                  : 'bg-transparent text-[#000000] hover:bg-[#e6e6e6]'
              }`}
            >
              <Link2 className="h-4 w-4" />
              Connected Agents ({activeConnections})
            </button>

            <button
              type="button"
              onClick={() => setTab('diagnostics')}
              className={`inline-flex items-center gap-[8px] rounded-full px-4 py-2 text-[16px] tracking-[0.01em] transition-colors duration-300 ${
                tab === 'diagnostics'
                  ? 'bg-[#000000] text-[#ffffff]'
                  : 'bg-transparent text-[#000000] hover:bg-[#e6e6e6]'
              }`}
            >
              <Activity className="h-4 w-4" />
              Diagnostics ({data.diagnostics.length})
            </button>
          </div>
        </section>

        {statusMessage && (
          <div className="rounded-[14px] bg-[#f0ddff] px-[24px] py-[16px] text-[16px] leading-[20.8px] tracking-[0.02em] text-[#2a0050]">
            {statusMessage}
          </div>
        )}

        {/* Tasks View */}
        {tab === 'tasks' && (
          <div className="grid grid-cols-1 gap-[24px] lg:grid-cols-12">
            <div className="flex flex-col gap-[16px] lg:col-span-7">
              <div className="relative flex items-center">
                <Search className="pointer-events-none absolute left-4 h-4 w-4 text-[#666666]" />
                <input
                  ref={searchRef}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Filter tasks (press /)"
                  className="h-12 w-full rounded-[11px] bg-[#ffffff] pl-11 pr-4 text-[16px] tracking-[0.02em] text-[#000000] placeholder-[#666666] outline-none focus:ring-2 focus:ring-[#b154f9]"
                />
              </div>

              {composerOpen && (
                <form
                  onSubmit={handleCreateTask}
                  className="rounded-[14px] bg-[#ffffff] p-[24px] flex flex-col gap-[16px]"
                >
                  <input
                    autoFocus
                    value={newTitle}
                    onChange={(e) => setNewTitle(e.target.value)}
                    placeholder="Task title"
                    className="h-12 w-full rounded-[11px] bg-[#f7f7f7] px-4 text-[16px] tracking-[0.02em] text-[#000000] placeholder-[#666666] outline-none focus:ring-2 focus:ring-[#b154f9]"
                  />
                  <input
                    value={newNote}
                    onChange={(e) => setNewNote(e.target.value)}
                    placeholder="Initial context note (optional)"
                    className="h-12 w-full rounded-[11px] bg-[#f7f7f7] px-4 text-[16px] tracking-[0.02em] text-[#000000] placeholder-[#666666] outline-none focus:ring-2 focus:ring-[#b154f9]"
                  />
                  <div className="flex items-center justify-end gap-[10px]">
                    <button
                      type="button"
                      onClick={() => setComposerOpen(false)}
                      className="inline-flex h-12 items-center rounded-[14px] border border-[#b154f9] bg-transparent px-4 text-[16px] tracking-[0.01em] text-[#000000] transition-colors duration-300 hover:bg-[#b154f9]/10"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={busy || !newTitle.trim()}
                      className="inline-flex h-12 items-center rounded-[14px] bg-[#000000] px-5 text-[16px] tracking-[0.01em] text-[#ffffff] transition-colors duration-300 hover:bg-[#2e2e2e] disabled:opacity-50"
                    >
                      Save task
                    </button>
                  </div>
                </form>
              )}

              <div className="rounded-[14px] bg-[#ffffff] p-[16px] flex flex-col gap-[8px]">
                {filteredTasks.map((task) => {
                  const isSelected = selectedTask?.id === task.id;
                  return (
                    <div
                      key={task.id}
                      onClick={() => setSelectedTaskId(task.id)}
                      className={`flex cursor-pointer items-center gap-[12px] rounded-[11px] p-[12px] transition-colors duration-200 ${
                        isSelected
                          ? 'bg-[#e6e6e6] text-[#111111]'
                          : 'bg-transparent text-[#000000] hover:bg-[#e6e6e6] hover:text-[#111111]'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleCycleStatus(task);
                        }}
                        title="Cycle status"
                        className="rounded-[10px] p-1 hover:bg-[#ffffff]"
                      >
                        <StatusGlyph status={task.status} />
                      </button>
                      <span className="w-16 shrink-0 font-mono text-[12px] leading-[15.6px] tracking-[0.01em] text-[#555555]">
                        {task.identifier}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-[16px] leading-[20.8px] tracking-[0.02em]">
                        {task.title}
                      </span>
                      {task.approvalStatus === 'pending_approval' && (
                        <span className="rounded-full bg-[#f0ddff] px-2.5 py-1 text-[12px] leading-[15.6px] tracking-[0.01em] text-[#2a0050]">
                          pending
                        </span>
                      )}
                      <span className="rounded-full bg-[#e1e1e1] px-2.5 py-1 text-[12px] leading-[15.6px] tracking-[0.01em] text-[#171717]">
                        {task.status}
                      </span>
                    </div>
                  );
                })}
                {filteredTasks.length === 0 && (
                  <div className="p-[16px] text-[16px] leading-[20.8px] tracking-[0.02em] text-[#555555]">
                    No matching tasks.
                  </div>
                )}
              </div>
            </div>

            {/* Right Detail Panel */}
            <div className="lg:col-span-5">
              {selectedTask ? (
                <div className="rounded-[14px] bg-[#ffffff] p-[24px] flex flex-col gap-[24px]">
                  <div className="flex items-center justify-between gap-[8px]">
                    <span className="font-mono text-[12px] leading-[15.6px] tracking-[0.01em] text-[#555555]">
                      {selectedTask.identifier}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleCycleStatus(selectedTask)}
                      className="inline-flex items-center gap-[8px] rounded-full bg-[#99e1f4] px-3 py-1 text-[12px] leading-[15.6px] tracking-[0.01em] text-[#03363d]"
                    >
                      <StatusGlyph status={selectedTask.status} />
                      {selectedTask.status}
                    </button>
                  </div>

                  <h2 className="text-[20px] leading-[26px] text-[#000000]">
                    {selectedTask.title}
                  </h2>

                  {selectedTask.approvalStatus === 'pending_approval' && (
                    <div className="flex items-center justify-between gap-[12px] rounded-[11px] bg-[#f0ddff] p-[12px]">
                      <span className="text-[12px] leading-[15.6px] tracking-[0.01em] text-[#2a0050]">
                        Suggested by an agent (awaiting approval)
                      </span>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleApproveTask(selectedTask.id)}
                        className="rounded-[14px] bg-[#b154f9] px-3 py-1.5 text-[12px] text-[#ffffff] hover:bg-[#8d31d3]"
                      >
                        Approve
                      </button>
                    </div>
                  )}

                  <div className="flex flex-col gap-[8px]">
                    <div className="text-[12px] leading-[15.6px] tracking-[0.01em] text-[#555555]">
                      Saved context notes
                    </div>
                    {selectedTask.contextNotes.length === 0 ? (
                      <p className="text-[16px] leading-[20.8px] tracking-[0.02em] text-[#666666]">
                        No context notes yet.
                      </p>
                    ) : (
                      <ul className="flex flex-col gap-[8px]">
                        {selectedTask.contextNotes.map((note, idx) => (
                          <li
                            key={idx}
                            className="rounded-[11px] bg-[#f7f7f7] p-[12px] text-[16px] leading-[20.8px] tracking-[0.02em] text-[#111111]"
                          >
                            {note}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>

                  <div className="flex flex-col gap-[8px]">
                    <div className="text-[12px] leading-[15.6px] tracking-[0.01em] text-[#555555]">
                      Unfinished work notes
                    </div>
                    {selectedTask.unfinishedNotes.length === 0 ? (
                      <p className="text-[16px] leading-[20.8px] tracking-[0.02em] text-[#666666]">
                        None recorded in the last confirmed checkpoint.
                      </p>
                    ) : (
                      <ul className="flex flex-col gap-[8px]">
                        {selectedTask.unfinishedNotes.map((note, idx) => (
                          <li
                            key={idx}
                            className="rounded-[11px] bg-[#ffdad6] p-[12px] text-[16px] leading-[20.8px] tracking-[0.02em] text-[#410002]"
                          >
                            {note}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              ) : (
                <div className="rounded-[14px] bg-[#ffffff] p-[24px] text-[16px] leading-[20.8px] tracking-[0.02em] text-[#555555]">
                  Select a task to inspect its context notes.
                </div>
              )}
            </div>
          </div>
        )}

        {/* Checkpoints View */}
        {tab === 'checkpoints' && (
          <div className="flex flex-col gap-[30px]">
            <section className="rounded-[14px] bg-[#ffffff] p-[24px]">
              <div className="text-[12px] leading-[15.6px] tracking-[0.01em] text-[#555555]">
                Last confirmed checkpoint
              </div>
              {lastChk ? (
                <div className="mt-[12px] flex flex-wrap items-center gap-[12px]">
                  <span className="rounded-full bg-[#f0ddff] px-3 py-1 font-mono text-[12px] leading-[15.6px] tracking-[0.01em] text-[#2a0050]">
                    {lastChk.checkpointId}
                  </span>
                  <span className="text-[20px] leading-[26px] text-[#000000]">
                    {lastChk.summary}
                  </span>
                  <span className="text-[12px] leading-[15.6px] tracking-[0.01em] text-[#555555]">
                    {lastChk.kind} · {new Date(lastChk.confirmedAt).toLocaleString()}
                  </span>
                </div>
              ) : (
                <p className="mt-[12px] text-[16px] leading-[20.8px] tracking-[0.02em] text-[#555555]">
                  No confirmed MCP context updates saved yet.
                </p>
              )}
              <p className="mt-[12px] text-[16px] leading-[20.8px] tracking-[0.02em] text-[#555555]">
                {data.checkpointDisclaimer}
              </p>
            </section>

            <section className="rounded-[14px] bg-[#ffffff] p-[24px] flex flex-col gap-[12px]">
              <div className="text-[20px] leading-[26px] text-[#000000]">
                Idempotent update ledger
              </div>
              {data.recentUpdates.map((u) => (
                <div
                  key={u.updateId}
                  className="flex flex-wrap items-center justify-between gap-[12px] rounded-[11px] bg-[#f7f7f7] p-[12px]"
                >
                  <div className="flex items-center gap-[12px] min-w-0">
                    <span className="rounded-full bg-[#99e1f4] px-2.5 py-1 font-mono text-[12px] leading-[15.6px] tracking-[0.01em] text-[#03363d]">
                      {u.checkpointId}
                    </span>
                    <span className="text-[16px] leading-[20.8px] tracking-[0.02em] text-[#000000] truncate">
                      {u.summary}
                    </span>
                  </div>
                  <span className="font-mono text-[12px] leading-[15.6px] tracking-[0.01em] text-[#555555]">
                    {u.kind} · {u.updateId}
                  </span>
                </div>
              ))}
              {data.recentUpdates.length === 0 && (
                <p className="text-[16px] leading-[20.8px] tracking-[0.02em] text-[#555555]">
                  No updates persisted yet.
                </p>
              )}
            </section>
          </div>
        )}

        {/* Connected Agents View */}
        {tab === 'connections' && (
          <div className="flex flex-col gap-[30px]">
            <section className="rounded-[14px] bg-[#ffffff] p-[24px] flex flex-col gap-[12px]">
              <div className="text-[20px] leading-[26px] text-[#000000]">
                Connect via MCP (Clerk OAuth 2.1)
              </div>
              <p className="text-[16px] leading-[20.8px] tracking-[0.02em] text-[#555555]">
                Add this endpoint to your coding agent. Authentication happens directly through
                Clerk OAuth—no API key copying required.
              </p>
              <div className="flex flex-wrap items-center justify-between gap-[12px] rounded-[11px] bg-[#f7f7f7] p-[12px]">
                <code className="font-mono text-[14px] text-[#000000] break-all">
                  {mcpEndpointUrl}
                </code>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard?.writeText(mcpEndpointUrl);
                    setStatusMessage(`Copied ${mcpEndpointUrl}`);
                  }}
                  className="inline-flex h-10 items-center rounded-[14px] border border-[#b154f9] bg-transparent px-4 text-[14px] text-[#000000] hover:bg-[#b154f9]/10"
                >
                  Copy MCP URL
                </button>
              </div>
            </section>

            <section className="rounded-[14px] bg-[#ffffff] p-[24px] flex flex-col gap-[16px]">
              <p className="text-[16px] leading-[20.8px] tracking-[0.02em] text-[#555555]">
                Agents connect directly without copyable keys. Disconnecting stops future MCP access
                immediately without retracting context already delivered.
              </p>
              {data.connections.map((conn) => (
                <div
                  key={conn.connectionId}
                  className="flex flex-wrap items-center justify-between gap-[16px] rounded-[11px] bg-[#f7f7f7] p-[16px]"
                >
                  <div className="flex items-center gap-[12px]">
                    <Terminal className="h-4 w-4 text-[#111111]" />
                    <div>
                      <div className="text-[16px] leading-[20.8px] tracking-[0.02em] text-[#000000]">
                        {conn.agentName}
                      </div>
                      <div className="font-mono text-[12px] leading-[15.6px] tracking-[0.01em] text-[#555555]">
                        {conn.connectionId} · {new Date(conn.createdAt).toLocaleString()}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-[12px]">
                    <span
                      className={`rounded-full px-3 py-1 text-[12px] leading-[15.6px] tracking-[0.01em] ${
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
                        className="inline-flex h-10 items-center gap-[8px] rounded-[14px] border border-[#b154f9] bg-transparent px-4 text-[14px] text-[#000000] transition-colors duration-300 hover:bg-[#b154f9]/10 disabled:opacity-50"
                      >
                        <Unplug className="h-4 w-4" />
                        Disconnect
                      </button>
                    )}
                  </div>
                </div>
              ))}
              {data.connections.length === 0 && (
                <p className="text-[16px] leading-[20.8px] tracking-[0.02em] text-[#555555]">
                  No connected agents registered for this account yet.
                </p>
              )}
            </section>
          </div>
        )}

        {/* Privacy-Safe Diagnostics View */}
        {tab === 'diagnostics' && (
          <section className="rounded-[14px] bg-[#ffffff] p-[24px] flex flex-col gap-[12px]">
            <p className="text-[16px] leading-[20.8px] tracking-[0.02em] text-[#555555]">
              Records server-side MCP request IDs, allowlisted operations, connection IDs, and
              safe status codes without storing request payloads or user work logs.
            </p>
            {data.diagnostics.map((log) => (
              <div
                key={log.requestId}
                className="flex flex-wrap items-center justify-between gap-[12px] rounded-[11px] bg-[#f7f7f7] p-[12px] font-mono text-[12px] leading-[15.6px] tracking-[0.01em]"
              >
                <span className="text-[#555555]">{log.requestId.slice(0, 8)}</span>
                <span className="flex-1 text-[#000000]">{log.operation}</span>
                <span className="text-[#555555]">{log.connectionId}</span>
                <span className="rounded-full bg-[#e1e1e1] px-2.5 py-0.5 text-[#171717]">
                  {log.status}
                </span>
                <span className="text-[#555555]">{log.durationMs}ms</span>
              </div>
            ))}
            {data.diagnostics.length === 0 && (
              <p className="text-[16px] leading-[20.8px] tracking-[0.02em] text-[#555555]">
                No MCP diagnostic entries recorded yet.
              </p>
            )}
          </section>
        )}
      </main>
    </div>
  );
}
