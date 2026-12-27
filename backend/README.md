# Backend (Express 5 + TypeScript)

The API, the background job queue (pg-boss) that runs the Python ingestion scripts, and the spoiler-safe
retrieval pipeline. Node.js 26, TypeScript 6.0, PostgreSQL with pgvector.

Configuration comes from `.env` at the repository root (see `../.env.example`). The layout, API table and
conventions are in [`../CLAUDE.md`](../CLAUDE.md).

## Commands

Run from the repository root (`pnpm install` first).

```bash
pnpm dev:backend                          # tsx watch, http://localhost:5001
pnpm --filter backend build               # tsc
pnpm --filter backend start               # node dist/server.js
pnpm --filter backend lint
pnpm --filter backend test                # unit tests (database and Gemini mocked)
TEST_DATABASE_URL=postgresql://postgres:<password>@localhost:5433/postgres \
  pnpm --filter backend test:integration  # real Postgres; creates and drops its own database
pnpm --filter backend migrate:up          # needs DATABASE_URL
pnpm --filter backend accounts:claim-local -- --email you@example.com
pnpm --filter backend smoke:models        # live Gemini check (costs a few cents)
pnpm --filter backend trial:models        # paid model comparison
```
