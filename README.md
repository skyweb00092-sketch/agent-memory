# Agent Memory

Shared context memory and task workspace for AI coding agents, backed by **Neon Postgres**, **Clerk Auth**, and a dedicated **Node MCP server**.

## Architecture

- **Web App (`app/`, `components/`):** Next.js 16 (App Router + Cache Components) with Clerk authentication (`proxy.ts`) and a Krepling-styled Architectural Minimalism UI (`#f1f1f1` surface, `#ffffff` 14px cards, `#b154f9` primary actions, `#000000` black actions).
- **Database (`db/`, `drizzle.config.ts`, `neon.ts`):** Neon Postgres via `pg` + Drizzle ORM (`DATABASE_URL` pooled for runtime, `DATABASE_URL_UNPOOLED` for schema pushes). Includes `projects`, `tasks`, `context_updates` (`UNIQUE(user_id, update_id)` ledger), `agent_connections`, and `diagnostic_logs`.
- **MCP Server (`mcp/server.ts`):** Streamable HTTP MCP server exposing `get_task_context`, `save_context_update`, and `check_update_status` with per-connection revocation and zero-payload server diagnostics.

## Setup

1. Configure `.env.local` via Neon (`neon init` / `neon deploy`) and Clerk (`NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`).
2. Push schema and build:

```bash
npm install
npm run db:push
npm run build
```

3. Run the web app, MCP server, and end-to-end verification:

```bash
npm run start       # Web UI on http://localhost:3000
npm run mcp         # MCP server on http://127.0.0.1:3100/mcp
npm run verify:e2e  # Verifies Next.js, Clerk auth gates, Neon Postgres, and MCP end-to-end
```
