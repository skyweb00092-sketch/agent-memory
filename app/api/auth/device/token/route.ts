import { NextResponse } from 'next/server';
import { pollDeviceAuthToken } from '@/lib/authToken';

export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { device_code?: string };
  if (!body.device_code?.trim()) {
    return NextResponse.json({ error: 'invalid_request' }, { status: 400 });
  }

  const poll = await pollDeviceAuthToken(body.device_code);
  if (poll.status === 'authorization_pending') {
    return NextResponse.json({ error: 'authorization_pending' }, { status: 400 });
  }
  if (poll.status === 'expired') {
    return NextResponse.json({ error: 'expired_token' }, { status: 400 });
  }
  if (poll.status === 'invalid') {
    return NextResponse.json({ error: 'invalid_grant' }, { status: 400 });
  }

  return NextResponse.json({
    access_token: poll.token,
    token_type: 'Bearer',
    token_last4: poll.tokenLast4,
    connection_id: poll.connectionId,
    scopes: poll.scopes,
  });
}
