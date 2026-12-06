import { auth } from '@clerk/nextjs/server';
import { NextResponse } from 'next/server';
import { approveDeviceAuthCode } from '@/lib/authToken';

export async function POST(req: Request) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = (await req.json().catch(() => ({}))) as { userCode?: string };
  if (!body.userCode?.trim()) {
    return NextResponse.json({ error: 'userCode is required' }, { status: 400 });
  }

  const result = await approveDeviceAuthCode(userId, body.userCode);
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 404 });
  }

  return NextResponse.json({
    ok: true,
    deviceName: result.deviceName,
  });
}
