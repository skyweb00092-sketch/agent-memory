import { handleCapturePost } from '@/lib/captureHandler';

export async function POST(req: Request) {
  return handleCapturePost(req);
}
