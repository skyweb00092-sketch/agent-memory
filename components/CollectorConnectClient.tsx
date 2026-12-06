'use client';

import { useState } from 'react';

function isAllowedLoopbackCallback(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') &&
      Boolean(parsed.port) &&
      parsed.pathname === '/callback'
    );
  } catch {
    return false;
  }
}

export function CollectorConnectClient({
  callbackUrl,
  state,
  agentName,
}: {
  callbackUrl: string;
  state: string;
  agentName: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [completed, setCompleted] = useState(false);

  const validCallback = isAllowedLoopbackCallback(callbackUrl);

  async function handleAuthorize() {
    if (!validCallback || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/collector/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentName }),
      });
      if (!res.ok) {
        const msg = await res.text();
        setError(msg || 'Authorization failed');
        return;
      }
      const data = (await res.json()) as { connectionId: string; token: string };
      const target = new URL(callbackUrl);
      target.searchParams.set('token', data.token);
      target.searchParams.set('connectionId', data.connectionId);
      if (state) target.searchParams.set('state', state);
      setCompleted(true);
      window.location.assign(target.toString());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to contact server');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto mt-16 max-w-lg rounded-[14px] bg-[#ffffff] p-8 text-[#000000]">
      <h1 className="text-[24px] leading-[32px] font-medium">Connect local collector</h1>
      <p className="mt-3 text-[15px] leading-[22px] text-[#2e2e2e]">
        This links <span className="font-mono text-[#000000]">{agentName}</span> on your computer to
        your Agent Memory account. You can disconnect this device anytime from the dashboard.
      </p>

      {!validCallback ? (
        <div className="mt-6 rounded-[11px] bg-[#ffdad6] p-4 text-[14px] text-[#410002]">
          Invalid loopback callback URL. Run <code className="font-mono">npx agent-memory-collector init</code> again.
        </div>
      ) : completed ? (
        <div className="mt-6 rounded-[11px] bg-[#f7f7f7] p-4 text-[14px] text-[#111111]">
          Credentials sent back to your terminal. You can close this browser tab.
        </div>
      ) : (
        <div className="mt-6 flex flex-col gap-3">
          {error && (
            <div className="rounded-[11px] bg-[#ffdad6] p-3 text-[14px] text-[#410002]">{error}</div>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleAuthorize()}
            className="inline-flex h-12 items-center justify-center rounded-[14px] bg-[#b154f9] px-5 text-[15px] font-medium text-[#ffffff] transition-colors duration-200 hover:bg-[#8d31d3] disabled:opacity-50"
          >
            {busy ? 'Authorizing...' : 'Authorize Local Collector'}
          </button>
        </div>
      )}
    </div>
  );
}
