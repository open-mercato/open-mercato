# Execution Plan: Authorize bundled Compose PostgreSQL in Docker dev entrypoints

## Goal

Fix the containerized dev startup loop where `docker/scripts/dev-entrypoint.sh` (monorepo) and `packages/create-app/template/docker/scripts/dev-entrypoint.sh` (standalone template) invoke `exec yarn dev` without authorizing the bundled Compose PostgreSQL service, causing `scripts/dev-database-write-guard.mjs` to block `mercato-postgres-${DEPLOY_ENV:-local}:5432/...` (and `postgres:5432/...` in standalone apps) as a remote database.

## Scope

- `packages/starter/src/database-write-guard.mjs` (source of truth) + synced mirrors:
  - `scripts/dev-database-write-guard.mjs`
  - `packages/create-app/template/scripts/dev-database-write-guard.mjs`
  - Add an additive, fail-closed `resolveComposeDatabaseAllowArg({ expectedHost, expectedPort = 5432, ...options })` helper that returns `--allow-remote-database=<resolved.target>` **only** when the resolved PostgreSQL host/port (parsed via `resolveDatabaseWriteTarget` / real `pg` connection parameters) matches the exact bundled Compose PostgreSQL service host and port.
- `docker/scripts/dev-entrypoint.sh` — use `exec_dev` helper on both `exec yarn dev` paths (normal and skip-rebuild fast path) to pass `--allow-remote-database=<target>` only when `resolveComposeDatabaseAllowArg` matches `mercato-postgres-${DEPLOY_ENV:-local}:5432`.
- `packages/create-app/template/docker/scripts/dev-entrypoint.sh` — use `exec_dev` helper to pass `--allow-remote-database=<target>` only when `resolveComposeDatabaseAllowArg` matches `postgres:5432`.
- Unit and regression tests:
  - `packages/starter/src/__tests__/database-write-guard.test.mjs`
  - `scripts/__tests__/dev-entrypoint-compose-db-guard.test.mjs`

### Non-goals

- Do not weaken `assertDatabaseWriteAllowed` for arbitrary non-loopback hosts; external or overridden `DATABASE_URL` hosts MUST remain blocked.
- Do not modify production Compose (`compose.fullapp.yml`) or host hybrid starter flows.

## Implementation Plan

### Phase 1: Bundled Compose DB authorization helper and dev entrypoints

- **1.1** Add `resolveComposeDatabaseAllowArg` to `packages/starter/src/database-write-guard.mjs` and mirror identically to `scripts/dev-database-write-guard.mjs` and `packages/create-app/template/scripts/dev-database-write-guard.mjs`.
- **1.2** Update `docker/scripts/dev-entrypoint.sh` and `packages/create-app/template/docker/scripts/dev-entrypoint.sh` to invoke `exec yarn dev` with the exact `--allow-remote-database=<target>` argument only when the resolved target matches the bundled Compose PostgreSQL service.

### Phase 2: Regression tests and validation

- **2.1** Add unit tests for `resolveComposeDatabaseAllowArg` in `packages/starter/src/__tests__/database-write-guard.test.mjs`.
- **2.2** Add shell/entrypoint regression tests in `scripts/__tests__/dev-entrypoint-compose-db-guard.test.mjs` covering both monorepo and `create-app` template entrypoints (bundled host authorized, custom `DEPLOY_ENV`, skip-rebuild fast path, external host withheld, loopback omitted).
- **2.3** Run targeted validation (`node --test`, `sh -n`, mirror parity).

## Risks

- Low risk: additive helper + narrowed entrypoint authorization; external hosts and invalid/missing `DATABASE_URL` fail closed so `dev-database-write-guard.mjs` keeps refusing unauthorized remote writes.

## Progress

PR: #14586

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Bundled Compose DB authorization helper and dev entrypoints

- [x] 1.1 Add `resolveComposeDatabaseAllowArg` to shared database write guard and mirrors — beccb903b8f
- [x] 1.2 Authorize bundled Compose PostgreSQL target in monorepo and template `dev-entrypoint.sh` — 3fb9f923f3e

### Phase 2: Regression tests and validation

- [x] 2.1 Add unit tests for `resolveComposeDatabaseAllowArg` — 7c970c70fb2
- [x] 2.2 Add entrypoint regression tests for monorepo and template `dev-entrypoint.sh` — e4359319ccb
- [x] 2.3 Run targeted validation suite — verified (261/261 starter tests, 85/85 guard & entrypoint tests, `sh -n`)
- [x] Post-review fix: assert end-to-end guard acceptance/refusal for both monorepo and create-app template entrypoints — 5504e76dfce
