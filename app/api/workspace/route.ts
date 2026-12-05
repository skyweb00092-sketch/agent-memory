import { auth } from '@clerk/nextjs/server';
import { NextResponse } from 'next/server';
import {
  approveTaskForUser,
  createTaskForUser,
  getWorkspaceSnapshot,
  updateTaskStatusForUser,
  type TaskPriority,
  type TaskStatus,
} from '@/lib/workspace';

export async function GET() {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const snapshot = await getWorkspaceSnapshot(userId);
  return NextResponse.json(snapshot);
}

export async function POST(req: Request) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const body = (await req.json()) as {
    projectId?: string;
    title?: string;
    priority?: TaskPriority;
    initialNote?: string;
  };
  if (!body.projectId || !body.title?.trim()) {
    return NextResponse.json({ error: 'projectId and title are required' }, { status: 400 });
  }
  const created = await createTaskForUser(userId, {
    projectId: body.projectId,
    title: body.title,
    priority: body.priority,
    initialNote: body.initialNote,
  });
  return NextResponse.json(created, { status: 201 });
}

export async function PATCH(req: Request) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const body = (await req.json()) as {
    taskId?: string;
    status?: TaskStatus;
    approve?: boolean;
  };
  if (!body.taskId) {
    return NextResponse.json({ error: 'taskId is required' }, { status: 400 });
  }
  if (body.approve) {
    const approved = await approveTaskForUser(userId, body.taskId);
    return NextResponse.json(approved);
  }
  if (!body.status) {
    return NextResponse.json({ error: 'status or approve is required' }, { status: 400 });
  }
  const updated = await updateTaskStatusForUser(userId, body.taskId, body.status);
  return NextResponse.json(updated);
}
