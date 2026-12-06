'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Show, SignInButton, UserButton } from '@clerk/nextjs';
import { CheckCircle2, Terminal } from 'lucide-react';

export function DeviceConnectClient({ initialCode }: { initialCode: string }) {
  const [userCode, setUserCode] = useState(initialCode);
  const [status, setStatus] = useState<'idle' | 'submitting' | 'approved' | 'error'>('idle');
  const [message, setMessage] = useState<string | null>(null);
  const [deviceInfo, setDeviceInfo] = useState<{
    deviceName: string;
    tokenLast4: string;
  } | null>(null);

  async function handleApprove(e: React.FormEvent) {
    e.preventDefault();
    if (!userCode.trim()) return;
    setStatus('submitting');
    setMessage(null);
    try {
      const res = await fetch('/api/auth/device/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userCode: userCode.trim().toUpperCase() }),
      });
      const json = (await res.json()) as {
        error?: string;
        deviceName?: string;
        tokenLast4?: string;
      };
      if (!res.ok) {
        setStatus('error');
        setMessage(json.error ?? 'Failed to approve code');
        return;
      }
      setStatus('approved');
      setDeviceInfo({
        deviceName: json.deviceName ?? 'linux-devbox',
        tokenLast4: json.tokenLast4 ?? '****',
      });
    } catch {
      setStatus('error');
      setMessage('Network error while approving device');
    }
  }

  return (
    <div className="min-h-screen bg-[#fafafa] text-[#000000]">
      <header className="border-b border-[#e6e6e6] bg-[#ffffff] px-4 py-4 sm:px-8">
        <div className="mx-auto flex max-w-[680px] items-center justify-between">
          <Link href="/" className="text-[18px] font-medium tracking-[-0.01em] text-[#000000]">
            Agent Memory
          </Link>
          <Show when="signed-in">
            <UserButton />
          </Show>
        </div>
      </header>

      <main className="mx-auto max-w-[540px] px-4 py-10 sm:py-16">
        <div className="rounded-[14px] border border-[#e6e6e6] bg-[#ffffff] p-6 sm:p-8">
          <div className="inline-flex items-center gap-2 rounded-full bg-[#f0ddff] px-3 py-1 text-[12px] text-[#2a0050]">
            <Terminal className="h-3.5 w-3.5" />
            Headless Devbox Login
          </div>

          <h1 className="mt-4 text-[24px] leading-[31px] tracking-[-0.02em] text-[#000000]">
            Approve your devbox collector
          </h1>
          <p className="mt-2 text-[14px] leading-[21px] text-[#555555]">
            Enter the code printed by <code className="rounded bg-[#f3f3f3] px-1.5 py-0.5 font-mono text-[13px]">amc login</code> on your headless Linux devbox.
          </p>

          <Show when="signed-out">
            <div className="mt-6">
              <SignInButton mode="modal">
                <button
                  type="button"
                  className="inline-flex h-12 w-full items-center justify-center rounded-[12px] bg-[#000000] px-5 text-[15px] text-[#ffffff] hover:bg-[#2e2e2e]"
                >
                  Sign in to approve devbox
                </button>
              </SignInButton>
            </div>
          </Show>

          <Show when="signed-in">
            {status === 'approved' && deviceInfo ? (
              <div className="mt-6 rounded-[12px] border border-[#99e1f4] bg-[#f4fcff] p-4">
                <div className="flex items-center gap-2 text-[15px] font-medium text-[#03363d]">
                  <CheckCircle2 className="h-5 w-5" />
                  Approved {deviceInfo.deviceName}
                </div>
                <p className="mt-2 text-[13px] text-[#03363d]">
                  Approved for your devbox. Your CLI will finish logging in and store its scoped token securely automatically.
                </p>
                <Link
                  href="/"
                  className="mt-4 inline-flex h-11 items-center rounded-[10px] bg-[#000000] px-4 text-[14px] text-[#ffffff]"
                >
                  Back to dashboard
                </Link>
              </div>
            ) : (
              <form onSubmit={handleApprove} className="mt-6 space-y-4">
                <div>
                  <label className="block text-[13px] font-medium text-[#2e2e2e]">
                    Device User Code
                  </label>
                  <input
                    type="text"
                    value={userCode}
                    onChange={(e) => setUserCode(e.target.value)}
                    placeholder="ABCD-EFGH"
                    className="mt-1.5 h-12 w-full rounded-[10px] border border-[#cccccc] px-3 font-mono text-[18px] tracking-[0.1em] uppercase focus:border-[#000000] focus:outline-none"
                  />
                </div>
                {message && (
                  <p className="text-[13px] text-[#f22f46]">{message}</p>
                )}
                <button
                  type="submit"
                  disabled={status === 'submitting' || !userCode.trim()}
                  className="inline-flex h-12 w-full items-center justify-center rounded-[12px] bg-[#b154f9] px-5 text-[15px] font-medium text-[#ffffff] hover:bg-[#8d31d3] disabled:opacity-50"
                >
                  {status === 'submitting' ? 'Approving…' : 'Approve Devbox'}
                </button>
              </form>
            )}
          </Show>
        </div>
      </main>
    </div>
  );
}
