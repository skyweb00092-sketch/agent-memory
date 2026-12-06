'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { UserButton } from '@clerk/nextjs';
import {
  Activity,
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  Download,
  FolderGit2,
  KeyRound,
  Layers,
  Plus,
  RefreshCw,
  Search,
  Shield,
  Sparkles,
  Terminal,
  Trash2,
  Unplug,
  X,
} from 'lucide-react';
import type { ConfirmedCheckpointData } from '@/db/schema';

export interface WorkspaceProjectCard {
  id: string;
  name: string;
  summary: string;
  whereYouStopped: string;
  taskPrefix: string | null;
  repoUrl: string | null;
  defaultBranch: string | null;
  captureEnabled: boolean;
  aiExtractorEnabled: boolean;
  captureSubagents: boolean;
  maxSeq: number;
  pipelineLag: number;
  lastConfirmedCheckpoint: ConfirmedCheckpointData | null;
  nextCheckpointSeq: number;
  updatedAt: string;
}

export interface WorkspaceWorkflowState {
  id: string;
  name: string;
  category: string;
  position: number;
}

export interface WorkspaceTask {
  id: string;
  projectId: string;
  identifier: string;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  workflowStateId: string | null;
  approvalStatus: string;
  contextNotes: string[];
  unfinishedNotes: string[];
  completedAt: string | null;
  updatedAt: string;
}

export interface WorkspaceActivityRow {
  id: string;
  taskId: string;
  field: string;
  oldValue: string | null;
  newValue: string | null;
  actorType: string;
  actorName: string;
  sourceTool: string;
  sourceEventId: string | null;
  createdAt: string;
}

export interface WorkspaceMemoryRow {
  id: string;
  kind: string;
  text: string;
  version: number;
  parentMemoryId: string | null;
  rootMemoryId: string;
  isLatest: boolean;
  isStatic: boolean;
  sourceCount: number;
  needsReview: boolean;
  forgetReason: string | null;
  occurredAt: string;
}

export interface WorkspaceEventRow {
  id: string;
  seq: number;
  sessionId: string;
  sourceTool: string;
  type: string;
  modelName: string | null;
  payload: Record<string, unknown>;
  occurredAt: string;
}

export interface WorkspaceConnectionRow {
  connectionId: string;
  userId: string;
  agentName: string;
  status: string;
  createdAt: string;
  revokedAt: string | null;
}

export interface WorkspaceTokenRow {
  id: string;
  connectionId: string;
  tokenLast4: string;
  scopes: string[];
  deviceId: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface WorkspaceDeviceRow {
  id: string;
  name: string;
  platform: string;
  lastSeenAt: string;
}

export interface WorkspaceDiagnosticRow {
  requestId: string;
  timestamp: string;
  operation: string;
  connectionId: string;
  status: string;
  durationMs: number;
}

export interface WorkspacePayload {
  projects: WorkspaceProjectCard[];
  activeProject:
    | (WorkspaceProjectCard & {
        nextTask: {
          id: string;
          identifier: string;
          title: string;
          priority: string;
          status: string;
        } | null;
      })
    | null;
  workflowStates: WorkspaceWorkflowState[];
  tasks: WorkspaceTask[];
  taskActivity: WorkspaceActivityRow[];
  memories: WorkspaceMemoryRow[];
  profile: { static: string[]; dynamic: string[] } | null;
  recentEvents: WorkspaceEventRow[];
  redactionAudit: Array<{ redactionType: string; count: number }>;
  connections: WorkspaceConnectionRow[];
  captureTokens: WorkspaceTokenRow[];
  devices: WorkspaceDeviceRow[];
  diagnostics: WorkspaceDiagnosticRow[];
  checkpointDisclaimer: string;
}

type NavTab = 'projects' | 'board' | 'memories' | 'devboxes' | 'pipeline';

function CategoryBadge({ category, name }: { category: string; name: string }) {
  const colors: Record<string, string> = {
    triage: 'bg-[#fff3cd] text-[#664d03]',
    backlog: 'bg-[#f3f3f3] text-[#555555]',
    unstarted: 'bg-[#e9ecef] text-[#171717]',
    started: 'bg-[#e0ebff] text-[#084298]',
    completed: 'bg-[#f0ddff] text-[#2a0050]',
    canceled: 'bg-[#f8d7da] text-[#842029]',
  };
  return (
    <span
      className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
        colors[category] ?? 'bg-[#e9ecef] text-[#171717]'
      }`}
    >
      {name}
    </span>
  );
}

export function WorkspaceShell({ initialData }: { initialData: WorkspacePayload }) {
  const [data, setData] = useState<WorkspacePayload>(initialData);
  const [selectedProjectId, setSelectedProjectId] = useState<string | undefined>(
    initialData.activeProject?.id
  );
  const [tab, setTab] = useState<NavTab>('projects');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(
    initialData.tasks[0]?.id ?? null
  );
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [newTaskPriority, setNewTaskPriority] = useState<'urgent' | 'high' | 'medium' | 'low'>('medium');
  const [newProjectName, setNewProjectName] = useState('');
  const [issuedTokenOnce, setIssuedTokenOnce] = useState<{
    token: string;
    deviceName: string;
  } | null>(null);
  const [deviceLabel, setDeviceLabel] = useState('boxes-devbox');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const activeProjectId = selectedProjectId ?? data.activeProject?.id;

  const refreshWorkspace = useCallback(
    async (projId?: string) => {
      const pid = projId ?? activeProjectId;
      const qs = pid ? `?projectId=${encodeURIComponent(pid)}` : '';
      const res = await fetch(`/api/workspace${qs}`, { cache: 'no-store' });
      if (res.ok) {
        const next = (await res.json()) as WorkspacePayload;
        setData(next);
        if (next.activeProject) {
          setSelectedProjectId(next.activeProject.id);
        }
      }
    },
    [activeProjectId]
  );

  // SSE live updates + 5 s polling fallback + phone tab visibility/focus refetch
  useEffect(() => {
    const pid = activeProjectId;
    let es: EventSource | null = null;
    if (pid) {
      try {
        es = new EventSource(`/api/projects/${encodeURIComponent(pid)}/stream`);
        es.onmessage = () => {
          void refreshWorkspace(pid);
        };
      } catch {
        // Fallback polling continues below
      }
    }

    const interval = setInterval(() => {
      void refreshWorkspace(pid);
    }, 5000);

    const onFocus = () => void refreshWorkspace(pid);
    const onVis = () => {
      if (document.visibilityState === 'visible') void refreshWorkspace(pid);
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVis);

    return () => {
      es?.close();
      clearInterval(interval);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [activeProjectId, refreshWorkspace]);

  const stateById = useMemo(
    () => new Map(data.workflowStates.map((s) => [s.id, s])),
    [data.workflowStates]
  );

  const selectedTask = useMemo(
    () => data.tasks.find((t) => t.id === selectedTaskId) ?? data.tasks[0] ?? null,
    [data.tasks, selectedTaskId]
  );

  const selectedTaskActivity = useMemo(
    () =>
      selectedTask
        ? data.taskActivity.filter((a) => a.taskId === selectedTask.id)
        : [],
    [data.taskActivity, selectedTask]
  );

  const filteredMemories = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return data.memories;
    return data.memories.filter(
      (m) =>
        m.text.toLowerCase().includes(q) ||
        m.kind.toLowerCase().includes(q)
    );
  }, [data.memories, searchQuery]);

  async function handleCreateProject(e: React.FormEvent) {
    e.preventDefault();
    if (!newProjectName.trim() || busy) return;
    setBusy(true);
    try {
      const res = await fetch('/api/workspace', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'project', name: newProjectName.trim() }),
      });
      if (res.ok) {
        const proj = (await res.json()) as { id: string };
        setNewProjectName('');
        setSelectedProjectId(proj.id);
        await refreshWorkspace(proj.id);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateTask(e: React.FormEvent) {
    e.preventDefault();
    if (!data.activeProject || !newTaskTitle.trim() || busy) return;
    setBusy(true);
    try {
      const res = await fetch('/api/workspace', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: data.activeProject.id,
          title: newTaskTitle.trim(),
          priority: newTaskPriority,
        }),
      });
      if (res.ok) {
        setNewTaskTitle('');
        await refreshWorkspace(data.activeProject.id);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleTaskAction(
    task: WorkspaceTask,
    action: 'update_state' | 'approve' | 'decline',
    state?: string
  ) {
    setBusy(true);
    try {
      await fetch('/api/workspace', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          taskId: task.id,
          projectId: task.projectId,
          action,
          state,
        }),
      });
      await refreshWorkspace(task.projectId);
    } finally {
      setBusy(false);
    }
  }

  async function handleIssueDevboxToken() {
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch('/api/tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceName: deviceLabel.trim() || 'linux-devbox',
          agentName: `amc (${deviceLabel.trim() || 'linux-devbox'})`,
        }),
      });
      if (res.ok) {
        const json = (await res.json()) as { token: string };
        setIssuedTokenOnce({
          token: json.token,
          deviceName: deviceLabel.trim() || 'linux-devbox',
        });
        await refreshWorkspace();
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleRevokeConnection(connectionId: string) {
    setBusy(true);
    try {
      await fetch('/api/tokens', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ connectionId }),
      });
      await refreshWorkspace();
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleProjectSetting(
    field: 'captureEnabled' | 'captureSubagents',
    nextVal: boolean
  ) {
    if (!data.activeProject) return;
    setBusy(true);
    try {
      await fetch('/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: data.activeProject.id,
          [field]: nextVal,
        }),
      });
      await refreshWorkspace(data.activeProject.id);
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteProject() {
    if (!data.activeProject) return;
    setBusy(true);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(data.activeProject.id)}/data`,
        { method: 'DELETE' }
      );
      if (res.ok) {
        setNotice(`Deleted all data for ${data.activeProject.name}`);
        setSelectedProjectId(undefined);
        await refreshWorkspace(undefined);
      }
    } finally {
      setBusy(false);
    }
  }

  const originHint =
    typeof window !== 'undefined' ? window.location.origin : 'https://agent-memory-jade.vercel.app';

  return (
    <div className="min-h-screen bg-[#fafafa] text-[#000000]">
      {/* Sticky Top Header */}
      <header className="sticky top-0 z-20 border-b border-[#e6e6e6] bg-[#ffffff] px-4 py-3 sm:px-6">
        <div className="mx-auto flex max-w-[1160px] flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className="inline-flex h-8 w-8 items-center justify-center rounded-[10px] bg-[#000000] text-[13px] font-semibold text-[#ffffff]">
              AM
            </span>
            <div>
              <h1 className="text-[16px] font-medium leading-tight text-[#000000]">
                Agent Memory
              </h1>
              <p className="text-[11px] text-[#666666]">
                {data.activeProject
                  ? `${data.activeProject.name} · seq ${data.activeProject.maxSeq}`
                  : 'Headless Capture & Shared Memory'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void refreshWorkspace()}
              className="inline-flex h-9 items-center gap-1.5 rounded-[10px] border border-[#e0e0e0] bg-[#ffffff] px-3 text-[13px] text-[#2e2e2e] hover:bg-[#f5f5f5]"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Refresh</span>
            </button>
            <UserButton />
          </div>
        </div>

        {/* Mobile-friendly Navigation Tabs */}
        <nav className="mx-auto mt-3 flex max-w-[1160px] gap-1.5 overflow-x-auto pb-1">
          {(
            [
              ['projects', 'Projects', Layers],
              ['board', `Board (${data.tasks.length})`, CheckCircle2],
              ['memories', `Memory (${data.memories.length})`, Sparkles],
              ['devboxes', `Devboxes (${data.captureTokens.filter((t) => !t.revokedAt).length})`, Terminal],
              ['pipeline', 'Pipeline & Privacy', Shield],
            ] as const
          ).map(([key, label, Icon]) => (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key)}
              className={`inline-flex shrink-0 items-center gap-1.5 rounded-[10px] px-3 py-2 text-[13px] font-medium transition-colors ${
                tab === key
                  ? 'bg-[#000000] text-[#ffffff]'
                  : 'bg-[#f3f3f3] text-[#2e2e2e] hover:bg-[#e6e6e6]'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {label}
            </button>
          ))}
        </nav>
      </header>

      <main className="mx-auto max-w-[1160px] px-4 py-6 sm:px-6">
        {notice && (
          <div className="mb-4 flex items-center justify-between rounded-[12px] border border-[#99e1f4] bg-[#f4fcff] px-4 py-3 text-[13px] text-[#03363d]">
            <span>{notice}</span>
            <button type="button" onClick={() => setNotice(null)}>
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

        {/* Empty State (no hard-coded sample project) */}
        {data.projects.length === 0 && tab !== 'devboxes' && (
          <div className="rounded-[14px] border border-[#e6e6e6] bg-[#ffffff] p-6 sm:p-8">
            <h2 className="text-[20px] font-medium text-[#000000]">
              No captured projects yet
            </h2>
            <p className="mt-2 max-w-[640px] text-[14px] leading-[22px] text-[#555555]">
              Connect your headless devbox collector <code className="rounded bg-[#f3f3f3] px-1.5 py-0.5 font-mono text-[12px]">amc</code> or create your first project below. Sessions from Antigravity, Codex, Claude Code, and Git will appear automatically.
            </p>
            <div className="mt-5 flex flex-wrap gap-3">
              <button
                type="button"
                onClick={() => setTab('devboxes')}
                className="inline-flex h-11 items-center gap-2 rounded-[10px] bg-[#b154f9] px-4 text-[14px] font-medium text-[#ffffff] hover:bg-[#8d31d3]"
              >
                <KeyRound className="h-4 w-4" />
                Connect a devbox
              </button>
            </div>
            <form onSubmit={handleCreateProject} className="mt-6 flex flex-wrap gap-2">
              <input
                type="text"
                value={newProjectName}
                onChange={(e) => setNewProjectName(e.target.value)}
                placeholder="Or create a project manually (e.g. my-app)"
                className="h-11 min-w-[240px] flex-1 rounded-[10px] border border-[#cccccc] px-3 text-[14px]"
              />
              <button
                type="submit"
                disabled={busy || !newProjectName.trim()}
                className="inline-flex h-11 items-center gap-1.5 rounded-[10px] bg-[#000000] px-4 text-[14px] text-[#ffffff] disabled:opacity-50"
              >
                <Plus className="h-4 w-4" />
                Create project
              </button>
            </form>
          </div>
        )}

        {/* PROJECTS TAB */}
        {tab === 'projects' && data.projects.length > 0 && (
          <div className="space-y-6">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {data.projects.map((p) => {
                const isSelected = p.id === data.activeProject?.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => {
                      setSelectedProjectId(p.id);
                      void refreshWorkspace(p.id);
                    }}
                    className={`rounded-[14px] border p-4 text-left transition-all ${
                      isSelected
                        ? 'border-[#000000] bg-[#ffffff] shadow-sm'
                        : 'border-[#e6e6e6] bg-[#ffffff] hover:border-[#b0b0b0]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 font-medium text-[#000000]">
                        <FolderGit2 className="h-4 w-4 text-[#b154f9]" />
                        {p.name}
                      </span>
                      <span className="rounded-full bg-[#f3f3f3] px-2 py-0.5 font-mono text-[11px] text-[#555555]">
                        seq {p.maxSeq}
                      </span>
                    </div>
                    <p className="mt-2 line-clamp-3 text-[13px] leading-[19px] text-[#444444]">
                      {p.whereYouStopped}
                    </p>
                  </button>
                );
              })}
            </div>

            {data.activeProject && (
              <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
                <div className="space-y-4 lg:col-span-2">
                  <div className="rounded-[14px] border border-[#e6e6e6] bg-[#ffffff] p-5">
                    <div className="flex items-center justify-between">
                      <h2 className="text-[16px] font-medium text-[#000000]">
                        Where you stopped
                      </h2>
                      <span className="text-[12px] text-[#666666]">
                        {data.activeProject.name}
                      </span>
                    </div>
                    <p className="mt-2 text-[14px] leading-[22px] text-[#171717]">
                      {data.activeProject.whereYouStopped}
                    </p>
                    {data.activeProject.nextTask && (
                      <div className="mt-4 rounded-[10px] bg-[#f4fcff] p-3 text-[13px] text-[#03363d]">
                        <strong>Next task:</strong>{' '}
                        <span className="font-mono">
                          {data.activeProject.nextTask.identifier}
                        </span>{' '}
                        [{data.activeProject.nextTask.priority}]{' '}
                        {data.activeProject.nextTask.title}
                      </div>
                    )}
                  </div>

                  <div className="rounded-[14px] border border-[#e6e6e6] bg-[#ffffff] p-5">
                    <h3 className="text-[15px] font-medium text-[#000000]">
                      Session event timeline
                    </h3>
                    <div className="mt-3 space-y-2.5">
                      {data.recentEvents.slice(0, 15).map((ev) => (
                        <div
                          key={ev.id}
                          className="rounded-[10px] border border-[#f0f0f0] bg-[#fafafa] p-3 text-[13px]"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#666666]">
                            <span className="font-mono">
                              #{ev.seq} · {ev.sourceTool} · {ev.type}
                              {ev.modelName ? ` · ${ev.modelName}` : ''}
                            </span>
                            <span>{new Date(ev.occurredAt).toLocaleString()}</span>
                          </div>
                          <p className="mt-1 break-words text-[#171717]">
                            {String(
                              ev.payload.content ??
                                ev.payload.message ??
                                ev.payload.file ??
                                ev.payload.command ??
                                ev.payload.title ??
                                JSON.stringify(ev.payload).slice(0, 180)
                            )}
                          </p>
                        </div>
                      ))}
                      {data.recentEvents.length === 0 && (
                        <p className="text-[13px] text-[#666666]">No session events yet.</p>
                      )}
                    </div>
                  </div>
                </div>

                {/* Project Profile Sidebar */}
                <div className="space-y-4">
                  <div className="rounded-[14px] border border-[#e6e6e6] bg-[#ffffff] p-5">
                    <h3 className="text-[15px] font-medium text-[#000000]">
                      Project Profile
                    </h3>
                    <div className="mt-3">
                      <p className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[#666666]">
                        Persistent
                      </p>
                      <ul className="mt-1.5 space-y-1 text-[13px] text-[#2e2e2e]">
                        {(data.profile?.static ?? []).length > 0 ? (
                          data.profile!.static.map((item, idx) => (
                            <li key={idx}>• {item}</li>
                          ))
                        ) : (
                          <li className="text-[#777777]">None repeated across sessions yet.</li>
                        )}
                      </ul>
                    </div>
                    <div className="mt-4">
                      <p className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[#666666]">
                        Recent Context
                      </p>
                      <ul className="mt-1.5 space-y-1 text-[13px] text-[#2e2e2e]">
                        {(data.profile?.dynamic ?? []).length > 0 ? (
                          data.profile!.dynamic.map((item, idx) => (
                            <li key={idx}>• {item}</li>
                          ))
                        ) : (
                          <li className="text-[#777777]">No active next steps.</li>
                        )}
                      </ul>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* BOARD TAB */}
        {tab === 'board' && data.activeProject && (
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
            <div className="space-y-4 lg:col-span-2">
              <form
                onSubmit={handleCreateTask}
                className="flex flex-wrap gap-2 rounded-[14px] border border-[#e6e6e6] bg-[#ffffff] p-4"
              >
                <input
                  type="text"
                  value={newTaskTitle}
                  onChange={(e) => setNewTaskTitle(e.target.value)}
                  placeholder="New task title..."
                  className="h-11 min-w-[200px] flex-1 rounded-[10px] border border-[#cccccc] px-3 text-[14px]"
                />
                <select
                  value={newTaskPriority}
                  onChange={(e) =>
                    setNewTaskPriority(e.target.value as 'urgent' | 'high' | 'medium' | 'low')
                  }
                  className="h-11 rounded-[10px] border border-[#cccccc] bg-[#ffffff] px-3 text-[13px]"
                >
                  <option value="urgent">Urgent</option>
                  <option value="high">High</option>
                  <option value="medium">Medium</option>
                  <option value="low">Low</option>
                </select>
                <button
                  type="submit"
                  disabled={busy || !newTaskTitle.trim()}
                  className="inline-flex h-11 items-center gap-1.5 rounded-[10px] bg-[#000000] px-4 text-[14px] text-[#ffffff] disabled:opacity-50"
                >
                  <Plus className="h-4 w-4" />
                  Add Task
                </button>
              </form>

              <div className="space-y-2.5">
                {data.tasks.map((task) => {
                  const ws = task.workflowStateId
                    ? stateById.get(task.workflowStateId)
                    : undefined;
                  const stateName = ws?.name ?? task.status;
                  const stateCategory = ws?.category ?? 'unstarted';
                  const isTriage = stateCategory === 'triage';

                  return (
                    <div
                      key={task.id}
                      onClick={() => setSelectedTaskId(task.id)}
                      className={`cursor-pointer rounded-[12px] border p-4 transition-colors ${
                        selectedTask?.id === task.id
                          ? 'border-[#000000] bg-[#ffffff]'
                          : 'border-[#e6e6e6] bg-[#ffffff] hover:border-[#b5b5b5]'
                      }`}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div>
                          <div className="flex items-center gap-2">
                            <span className="font-mono text-[12px] font-semibold text-[#555555]">
                              {task.identifier}
                            </span>
                            <CategoryBadge category={stateCategory} name={stateName} />
                            <span className="text-[11px] uppercase text-[#666666]">
                              {task.priority}
                            </span>
                          </div>
                          <p className="mt-1 text-[15px] font-medium text-[#000000]">
                            {task.title}
                          </p>
                        </div>

                        <div
                          className="flex flex-wrap items-center gap-2"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {isTriage ? (
                            <>
                              <button
                                type="button"
                                onClick={() => void handleTaskAction(task, 'approve')}
                                className="inline-flex h-10 items-center gap-1 rounded-[10px] bg-[#b154f9] px-3 text-[13px] font-medium text-[#ffffff]"
                              >
                                <Check className="h-3.5 w-3.5" />
                                Approve
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleTaskAction(task, 'decline')}
                                className="inline-flex h-10 items-center gap-1 rounded-[10px] border border-[#cccccc] bg-[#ffffff] px-3 text-[13px] text-[#444444]"
                              >
                                <X className="h-3.5 w-3.5" />
                                Decline
                              </button>
                            </>
                          ) : (
                            <select
                              value={stateName}
                              onChange={(e) =>
                                void handleTaskAction(task, 'update_state', e.target.value)
                              }
                              className="h-10 rounded-[10px] border border-[#cccccc] bg-[#ffffff] px-2.5 text-[13px]"
                            >
                              {data.workflowStates.map((s) => (
                                <option key={s.id} value={s.name}>
                                  {s.name}
                                </option>
                              ))}
                            </select>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
                {data.tasks.length === 0 && (
                  <p className="rounded-[12px] border border-[#e6e6e6] bg-[#ffffff] p-5 text-[14px] text-[#666666]">
                    No tasks in this project yet.
                  </p>
                )}
              </div>
            </div>

            {/* Task Activity History Drawer */}
            <div className="rounded-[14px] border border-[#e6e6e6] bg-[#ffffff] p-5">
              <h3 className="flex items-center gap-2 text-[15px] font-medium text-[#000000]">
                <Clock className="h-4 w-4 text-[#635bff]" />
                Task Activity {selectedTask ? `· ${selectedTask.identifier}` : ''}
              </h3>
              <div className="mt-3 space-y-2.5">
                {selectedTaskActivity.map((act) => (
                  <div
                    key={act.id}
                    className="rounded-[10px] border border-[#f0f0f0] bg-[#fafafa] p-3 text-[12px]"
                  >
                    <p className="font-medium text-[#171717]">
                      {act.actorName} ({act.actorType}) changed {act.field}
                    </p>
                    <p className="mt-0.5 text-[#555555]">
                      {act.oldValue ?? '—'} → {act.newValue ?? '—'}
                    </p>
                    <p className="mt-1 font-mono text-[10px] text-[#777777]">
                      via {act.sourceTool}
                      {act.sourceEventId ? ` · ev ${act.sourceEventId.slice(0, 8)}` : ''}
                    </p>
                  </div>
                ))}
                {selectedTaskActivity.length === 0 && (
                  <p className="text-[13px] text-[#666666]">
                    Select a task to view its state transition log.
                  </p>
                )}
              </div>
            </div>
          </div>
        )}

        {/* MEMORIES TAB */}
        {tab === 'memories' && (
          <div className="space-y-4">
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-3.5 h-4 w-4 text-[#777777]" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter extracted memories by text or kind..."
                className="h-11 w-full rounded-[12px] border border-[#e0e0e0] bg-[#ffffff] pl-9 pr-4 text-[14px]"
              />
            </div>

            <div className="space-y-2.5">
              {filteredMemories.map((m) => (
                <div
                  key={m.id}
                  className={`rounded-[12px] border p-4 ${
                    m.isLatest
                      ? 'border-[#e6e6e6] bg-[#ffffff]'
                      : 'border-[#efefef] bg-[#f7f7f7] opacity-75'
                  }`}
                >
                  <div className="flex flex-wrap items-center gap-2 text-[11px]">
                    <span className="rounded-full bg-[#f0ddff] px-2.5 py-0.5 font-medium text-[#2a0050]">
                      {m.kind}
                    </span>
                    <span className="font-mono text-[#555555]">
                      v{m.version} · {m.isLatest ? 'latest' : m.forgetReason ?? 'superseded'} · sources={m.sourceCount}
                    </span>
                    {m.needsReview && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-[#fff3cd] px-2 py-0.5 text-[#664d03]">
                        <AlertTriangle className="h-3 w-3" />
                        conflict review
                      </span>
                    )}
                  </div>
                  <p className="mt-2 text-[14px] text-[#111111]">{m.text}</p>
                </div>
              ))}
              {filteredMemories.length === 0 && (
                <p className="rounded-[12px] border border-[#e6e6e6] bg-[#ffffff] p-5 text-[14px] text-[#666666]">
                  No extracted memories match your filter yet.
                </p>
              )}
            </div>
          </div>
        )}

        {/* DEVBOXES & AUTH TAB */}
        {tab === 'devboxes' && (
          <div className="space-y-6">
            <div className="rounded-[14px] border border-[#e6e6e6] bg-[#ffffff] p-5 sm:p-6">
              <h2 className="text-[17px] font-medium text-[#000000]">
                Connect a headless devbox
              </h2>
              <p className="mt-1 text-[13px] text-[#555555]">
                Generate a scoped <code className="font-mono">capture:write + mcp:read</code> token (shown once, stored hashed) or approve via <code className="font-mono">amc login</code> on your phone.
              </p>

              <div className="mt-4 flex flex-wrap gap-2">
                <input
                  type="text"
                  value={deviceLabel}
                  onChange={(e) => setDeviceLabel(e.target.value)}
                  placeholder="Devbox name (e.g. boxes-devbox)"
                  className="h-11 min-w-[200px] flex-1 rounded-[10px] border border-[#cccccc] px-3 text-[14px]"
                />
                <button
                  type="button"
                  onClick={() => void handleIssueDevboxToken()}
                  disabled={busy}
                  className="inline-flex h-11 items-center gap-1.5 rounded-[10px] bg-[#b154f9] px-4 text-[14px] font-medium text-[#ffffff] hover:bg-[#8d31d3]"
                >
                  <KeyRound className="h-4 w-4" />
                  Connect a devbox
                </button>
              </div>

              {issuedTokenOnce && (
                <div className="mt-4 rounded-[12px] border border-[#b154f9] bg-[#fbf7ff] p-4 text-[13px]">
                  <p className="font-medium text-[#2a0050]">
                    Save this token now (shown once for {issuedTokenOnce.deviceName}):
                  </p>
                  <pre className="mt-2 overflow-x-auto rounded-[8px] bg-[#171717] p-3 font-mono text-[12px] text-[#ffffff]">
                    {`npx amc init --url ${originHint} --token ${issuedTokenOnce.token}`}
                  </pre>
                </div>
              )}
            </div>

            <div className="rounded-[14px] border border-[#e6e6e6] bg-[#ffffff] p-5">
              <h3 className="text-[15px] font-medium text-[#000000]">
                Active Connections & Devbox Tokens
              </h3>
              <div className="mt-3 space-y-2.5">
                {data.connections.map((c) => {
                  const tok = data.captureTokens.find((t) => t.connectionId === c.connectionId);
                  return (
                    <div
                      key={c.connectionId}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-[#f0f0f0] p-3 text-[13px]"
                    >
                      <div>
                        <p className="font-medium text-[#111111]">
                          {c.agentName}{' '}
                          {tok ? (
                            <span className="font-mono text-[12px] text-[#666666]">
                              (...{tok.tokenLast4})
                            </span>
                          ) : null}
                        </p>
                        <p className="text-[11px] text-[#666666]">
                          status={c.status} · {c.connectionId}
                          {tok?.lastUsedAt
                            ? ` · last used ${new Date(tok.lastUsedAt).toLocaleString()}`
                            : ''}
                        </p>
                      </div>
                      {c.status === 'active' && (
                        <button
                          type="button"
                          onClick={() => void handleRevokeConnection(c.connectionId)}
                          className="inline-flex h-10 items-center gap-1.5 rounded-[10px] border border-[#f22f46] px-3 text-[13px] text-[#f22f46]"
                        >
                          <Unplug className="h-3.5 w-3.5" />
                          Revoke
                        </button>
                      )}
                    </div>
                  );
                })}
                {data.connections.length === 0 && (
                  <p className="text-[13px] text-[#666666]">No devbox or MCP connections yet.</p>
                )}
              </div>
            </div>
          </div>
        )}

        {/* PIPELINE & PRIVACY TAB */}
        {tab === 'pipeline' && (
          <div className="space-y-6">
            <div className="rounded-[14px] border border-[#e6e6e6] bg-[#ffffff] p-5">
              <h2 className="flex items-center gap-2 text-[16px] font-medium text-[#000000]">
                <Activity className="h-4 w-4 text-[#b154f9]" />
                Pipeline Lag & Cost Guardrails
              </h2>
              <p className="mt-2 text-[13px] text-[#555555]">
                AI Extractor: <strong>OFF</strong> ($0 spent). Local 384-dim embeddings & rule extractor active.
              </p>

              <div className="mt-4 overflow-x-auto">
                <table className="w-full text-left text-[13px]">
                  <thead className="border-b border-[#ececec] text-[11px] uppercase text-[#666666]">
                    <tr>
                      <th className="py-2 pr-4">Project</th>
                      <th className="py-2 pr-4">Max Seq</th>
                      <th className="py-2 pr-4">Lag</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#f3f3f3]">
                    {data.projects.map((p) => (
                      <tr key={p.id}>
                        <td className="py-2 pr-4 font-medium">{p.name}</td>
                        <td className="py-2 pr-4 font-mono">{p.maxSeq}</td>
                        <td className="py-2 pr-4 font-mono">{p.pipelineLag}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {data.activeProject && (
              <div className="rounded-[14px] border border-[#e6e6e6] bg-[#ffffff] p-5 space-y-4">
                <h3 className="text-[15px] font-medium text-[#000000]">
                  Privacy & Project Controls ({data.activeProject.name})
                </h3>

                <div className="flex flex-wrap gap-3">
                  <button
                    type="button"
                    onClick={() =>
                      void handleToggleProjectSetting(
                        'captureEnabled',
                        !data.activeProject!.captureEnabled
                      )
                    }
                    className="inline-flex h-11 items-center rounded-[10px] border border-[#cccccc] px-4 text-[13px]"
                  >
                    Capture: {data.activeProject.captureEnabled ? 'Enabled' : 'Paused'}
                  </button>

                  <button
                    type="button"
                    onClick={() =>
                      void handleToggleProjectSetting(
                        'captureSubagents',
                        !data.activeProject!.captureSubagents
                      )
                    }
                    className="inline-flex h-11 items-center rounded-[10px] border border-[#cccccc] px-4 text-[13px]"
                  >
                    Subagent summaries:{' '}
                    {data.activeProject.captureSubagents ? 'Included' : 'Excluded'}
                  </button>

                  <a
                    href={`/api/projects/${encodeURIComponent(data.activeProject.id)}/export`}
                    className="inline-flex h-11 items-center gap-1.5 rounded-[10px] border border-[#cccccc] px-4 text-[13px] text-[#111111]"
                  >
                    <Download className="h-4 w-4" />
                    Export NDJSON
                  </a>

                  <button
                    type="button"
                    onClick={() => void handleDeleteProject()}
                    className="inline-flex h-11 items-center gap-1.5 rounded-[10px] border border-[#f22f46] px-4 text-[13px] text-[#f22f46]"
                  >
                    <Trash2 className="h-4 w-4" />
                    Delete All Project Data
                  </button>
                </div>

                <div>
                  <p className="text-[12px] font-medium text-[#444444]">
                    Redaction Audit (counts only, zero secret text stored):
                  </p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {data.redactionAudit.map((r) => (
                      <span
                        key={r.redactionType}
                        className="rounded-full bg-[#f3f3f3] px-3 py-1 font-mono text-[11px]"
                      >
                        {r.redactionType}: {r.count}
                      </span>
                    ))}
                    {data.redactionAudit.length === 0 && (
                      <span className="text-[12px] text-[#777777]">0 redactions logged.</span>
                    )}
                  </div>
                </div>
              </div>
            )}

            <div className="rounded-[14px] border border-[#e6e6e6] bg-[#ffffff] p-5">
              <h3 className="text-[15px] font-medium text-[#000000]">
                Recent Diagnostics (no payload content)
              </h3>
              <div className="mt-3 space-y-1.5 font-mono text-[11px] text-[#555555]">
                {data.diagnostics.slice(0, 12).map((d) => (
                  <div key={d.requestId} className="flex flex-wrap justify-between gap-2">
                    <span>
                      {d.operation} · {d.status} · {d.durationMs}ms
                    </span>
                    <span>{new Date(d.timestamp).toLocaleTimeString()}</span>
                  </div>
                ))}
                {data.diagnostics.length === 0 && (
                  <p className="text-[13px] text-[#777777]">No diagnostics yet.</p>
                )}
              </div>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
