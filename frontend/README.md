# Frontend (React 19 + Vite 8)

The web client: library, reader and comic viewer, chat, recap, character cast, knowledge graph, chapter
manager, upload/admin page and login. Plain CSS only.

## Commands

Run from the repository root (`pnpm install` first).

```bash
pnpm dev:frontend               # http://localhost:5173, expects the API on :5001
pnpm --filter frontend build    # tsc -b && vite build
pnpm --filter frontend lint
pnpm --filter frontend test     # Vitest + React Testing Library + jsdom
```

All requests go through `src/api/client.ts` (ESLint forbids `fetch` elsewhere). Model-written markdown is
rendered with `src/components/SafeMarkdown.tsx`.
