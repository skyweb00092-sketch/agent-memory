import { NextResponse } from 'next/server';
import { authenticateRequestOrClerk } from '@/lib/authToken';
import {
  createProjectForUser,
  createTaskViaBus,
  getWorkspaceSnapshot,
  updateTaskStateViaBus,
  type TaskPriority,
} from '@/lib/workspace';

export async function GET(req: Request) {
  const authResult = await authenticateRequestOrClerk(req, 'mcp:read');
  if (!authResult.ok) {
    return NextResponse.json({ error: authResult.error }, { status: authResult.status });
  }
  const url = new URL(req.url);
  const selectedProjectId = url.searchParams.get('projectId') ?? undefined;
  const snapshot = await getWorkspaceSnapshot(authResult.userId, selectedProjectId);
  return NextResponse.json(snapshot);
}

export async function POST(req: Request) {
  const authResult = await authenticateRequestOrClerk(req);
  if (!authResult.ok) {
    return NextResponse.json({ error: authResult.error }, { status: authResult.status });
  }

  const body = (await req.json().catch(() => ({}))) as {
    kind?: 'project' | 'task';
    name?: string;
    repoUrl?: string;
    defaultBranch?: string;
    projectId?: string;
    title?: string;
    description?: string;
    priority?: TaskPriority;
    initialNote?: string;
    state?: string;
  };

  if (body.kind === 'project') {
    if (!body.name?.trim()) {
      return NextResponse.json({ error: 'Project name is required' }, { status: 400 });
    }
    const createdProject = await createProjectForUser(authResult.userId, {
      name: body.name,
      repoUrl: body.repoUrl,
      defaultBranch: body.defaultBranch,
    });
    return NextResponse.json(createdProject, { status: 201 });
  }

  if (!body.projectId || !body.title?.trim()) {
    return NextResponse.json({ error: 'projectId and title are required' }, { status: 400 });
  }

  const created = await createTaskViaBus(authResult.userId, {
    projectId: body.projectId,
    title: body.title,
    description: body.description,
    priority: body.priority,
    initialNote: body.initialNote,
    state: body.state,
    actorType: authResult.via === 'clerk' ? 'human' : 'ai',
    sourceTool: authResult.via === 'clerk' ? 'dashboard' : 'mcp',
  });

  return NextResponse.json(created, { status: 201 });
}

export async function PATCH(req: Request) {
  const authResult = await authenticateRequestOrClerk(req);
  if (!authResult.ok) {
    return NextResponse.json({ error: authResult.error }, { status: authResult.status });
  }

  const body = (await req.json().catch(() => ({}))) as {
    taskId?: string;
    identifier?: string;
    projectId?: string;
    state?: string;
    status?: string;
    action?: 'update_state' | 'approve' | 'decline';
    approve?: boolean;
  };

  if (!body.taskId && !body.identifier) {
    return NextResponse.json({ error: 'taskId or identifier is required' }, { status: 400 });
  }

  const action = body.action ?? (body.approve ? 'approve' : 'update_state');
  const targetState = body.state ?? body.status;

  if (action === 'update_state' && !targetState) {
    return NextResponse.json({ error: 'state, status, or action is required' }, { status: 400 });
  }

  const updated = await updateTaskStateViaBus(authResult.userId, {
    taskId: body.taskId,
    identifier: body.identifier,
    projectId: body.projectId,
    action,
    state: targetState,
    actorType: authResult.via === 'clerk' ? 'human' : 'ai',
    sourceTool: authResult.via === 'clerk' ? 'dashboard' : 'mcp',
  });

  return NextResponse.json(updated);
}
