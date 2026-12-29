# Workspace rules

## Git handoff and delivery

- Apply handoff patch series directly on the existing `main` branch. Do not create a branch, worktree, or stash for the handoff, and do not use Git bundles.
- Never delete pre-existing branches or worktrees just to simplify a handoff.
- Prefer `git am` for mailbox patches. If it fails, abort the incomplete application before retrying with `git am -3`; inspect conflicts before editing.

## Verification

- Run `bun run typecheck` and `bun test` before delivering runtime changes.
- For experience-memory changes, also run `bun test tests/conventions.test.ts tests/convention-loop.test.ts`.
- Keep migration and acceptance fixtures in the OS temporary directory and clean them up after the run.
