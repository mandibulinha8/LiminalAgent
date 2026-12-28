# Liminal project instructions

## Verification

- After changes run `pnpm typecheck`, `pnpm lint`, and `pnpm test`.
- Automated tests use mocked providers and temporary workspaces; never run cloud integration automatically.
- Live local-server tests are opt-in via `LIMINAL_LIVE_LOCAL=1` (see README).

## Conventions

- Strict TypeScript ESM pnpm workspace: `apps/cli`, `apps/desktop`, `packages/core`, `packages/providers`, `packages/config`, `packages/shared`.
- `packages/core` must stay free of terminal and Electron APIs; UI adapters live in `apps/`.
- Tool output stays bounded and workspace paths stay contained; destructive shell commands are always denied.
- Sessions and local run data live under `.liminal/` and are never committed.
- `tasks.md` and `pendingtasks.md` are local working documents (gitignored, like `liminal.config.json`); they track verified progress — a task is checked only after its acceptance criteria are verified.