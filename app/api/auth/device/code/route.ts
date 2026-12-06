import { NextResponse } from 'next/server';
import { createDeviceAuthCode, type CaptureScope } from '@/lib/authToken';

export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as {
    deviceName?: string;
    scopes?: CaptureScope[];
  };
  const created = await createDeviceAuthCode({
    deviceName: body.deviceName,
    scopes: body.scopes,
  });

  const url = new URL(req.url);
  const verificationUri = `${url.origin}/connect/device`;
  return NextResponse.json({
    device_code: created.deviceCode,
    user_code: created.userCode,
    verification_uri: verificationUri,
    verification_uri_complete: `${verificationUri}?code=${encodeURIComponent(created.userCode)}`,
    expires_in: created.expiresIn,
    interval: created.interval,
  });
}
