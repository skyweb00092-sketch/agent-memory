import { createAgentMemoryMcpRouteHandlers } from '@/lib/mcpServerHandler';

const handlers = createAgentMemoryMcpRouteHandlers();

export const { GET, POST, DELETE, OPTIONS } = handlers;
