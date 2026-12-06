import { Show, SignInButton, SignUpButton } from '@clerk/nextjs';
import { Suspense } from 'react';
import { CollectorConnectClient } from '@/components/CollectorConnectClient';

async function CollectorParamsContent({
  searchParams,
}: {
  searchParams: Promise<{ callback?: string; state?: string; agentName?: string }>;
}) {
  const params = await searchParams;
  const callbackUrl = params.callback ?? '';
  const state = params.state ?? '';
  const agentName = params.agentName ?? 'agent-memory-collector';

  return (
    <>
      <Show when="signed-out">
        <div className="mx-auto mt-16 max-w-lg rounded-[14px] bg-[#ffffff] p-8">
          <h1 className="text-[24px] leading-[32px] font-medium">Sign in to connect collector</h1>
          <p className="mt-3 text-[15px] leading-[22px] text-[#2e2e2e]">
            Sign in or create an Agent Memory account to link your local coding sessions.
          </p>
          <div className="mt-6 flex items-center gap-3">
            <SignInButton mode="modal">
              <button
                type="button"
                className="inline-flex h-11 items-center rounded-[14px] bg-[#000000] px-5 text-[15px] font-medium text-[#ffffff] hover:bg-[#2e2e2e]"
              >
                Sign in
              </button>
            </SignInButton>
            <SignUpButton mode="modal">
              <button
                type="button"
                className="inline-flex h-11 items-center rounded-[14px] border border-[#b154f9] px-5 text-[15px] font-medium text-[#000000] hover:bg-[#b154f9]/10"
              >
                Create account
              </button>
            </SignUpButton>
          </div>
        </div>
      </Show>
      <Show when="signed-in">
        <CollectorConnectClient callbackUrl={callbackUrl} state={state} agentName={agentName} />
      </Show>
    </>
  );
}

export default function ConnectCollectorPage({
  searchParams,
}: {
  searchParams: Promise<{ callback?: string; state?: string; agentName?: string }>;
}) {
  return (
    <div className="min-h-screen bg-[#f1f1f1] px-4 py-8 text-[#000000]">
      <Suspense fallback={<div className="mx-auto mt-16 max-w-lg p-8 text-[#555555]">Loading...</div>}>
        <CollectorParamsContent searchParams={searchParams} />
      </Suspense>
    </div>
  );
}
