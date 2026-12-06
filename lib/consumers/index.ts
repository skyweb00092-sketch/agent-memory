import { sweepSessionTimeouts } from '@/lib/events/bus';
import { drainBoardConsumer } from './board';
import { drainMemoryConsumer } from './memory';
import { drainSummaryConsumer } from './summary';

export async function drainAllConsumers(
  projectId: string,
  opts?: { now?: Date }
): Promise<{
  projectId: string;
  board: { processed: number; lastSeq: number };
  memory: { processed: number; lastSeq: number };
  summary: { processed: number; lastSeq: number };
  timeouts: { idled: number; crashed: number };
}> {
  const timeouts = await sweepSessionTimeouts(projectId, opts?.now ?? new Date());
  const board = await drainBoardConsumer(projectId);
  const memory = await drainMemoryConsumer(projectId);
  const summary = await drainSummaryConsumer(projectId);

  return {
    projectId,
    board,
    memory,
    summary,
    timeouts,
  };
}
