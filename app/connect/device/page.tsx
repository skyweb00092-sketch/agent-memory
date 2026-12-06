import { Suspense } from 'react';
import { DeviceConnectClient } from '@/components/DeviceConnectClient';

async function DevicePageContent({
  searchParams,
}: {
  searchParams: Promise<{ code?: string }>;
}) {
  const params = await searchParams;
  return <DeviceConnectClient initialCode={params.code ?? ''} />;
}

export default function ConnectDevicePage(props: {
  searchParams: Promise<{ code?: string }>;
}) {
  return (
    <Suspense fallback={<div className="min-h-screen bg-[#fafafa]" />}>
      <DevicePageContent searchParams={props.searchParams} />
    </Suspense>
  );
}
