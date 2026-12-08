# ybb-platform

Services: `services/api` (NestJS + Prisma), `services/payment` (Go), `services/file` (FastAPI), `services/notification` (NestJS), `services/admin-dashboard` (Next.js 16). Merging to `dev` deploys production. Branch from `dev`, and use one worktree per agent. Stage explicit paths and never `git add` a directory.

## Code economy

- **Scope first.** Before you edit, list every caller, test, fixture, export and config that your change reaches, and update all of them.
- **Reuse before writing.** Use what this repo already has first, then the standard library or an installed dependency, and only then the minimum new code. Never add a dependency for a few lines.
- **Nothing speculative.** No wrappers, options, config knobs or "for later" abstractions that the task did not ask for.
- **Fix bugs at the root, once.** Grep every caller of the shared code before changing it.
- **Test what can break.** Non-trivial logic (a branch, a loop, a parser, money, security) gets one small test. Trivial changes need none.
- **Mark known shortcuts.** A shortcut with a known limit gets a `ponytail:` comment that names the limit and when to upgrade.
- **Never cut** validation at trust boundaries, error handling that prevents data loss, security, determinism or accessibility.
- **File size.** Split files by concern, aiming for about 300 lines with a cap of 400. A file that is already over the cap may only shrink: put new logic in a new file.
- **Tests.** API: `cd services/api && npx jest <path>`. Notification: `cd services/notification && npx jest <path> --maxWorkers=2`. Dashboard: `cd services/admin-dashboard && npx vitest run <path>`. Never run more than 4 jest workers.
- **Dependencies.** Builds use `npm ci`. Add dependencies with npm and commit `package-lock.json`.
