# Execution Plan: Run production Docker Compose app and MCP services as non-root `omuser`

## Goal

Stop production Docker Compose stacks from overriding the `open-mercato/app` runner image's non-root `USER omuser` (`1001`) back to `user: "0"`, so production `app`, auto-spawned workers, and `mcp` run unprivileged while preserving init-marker, local-storage, cache, and shared MCP transport-key access.

## Scope

- Pre-create and assign ownership for `/tmp/init-marker`, `/run/mcp-shared` (`1001:54817`, mode `0750`), and `/app/node_modules/.cache` in the `runner` stage of `Dockerfile` and `packages/create-app/template/Dockerfile`.
- Remove `user: "0"` from `app` and `mcp` in `starters/docker/compose.fullapp.yml`, its byte-identical root duplicate `docker-compose.fullapp.yml`, and `packages/create-app/template/docker-compose.fullapp.yml`, and grant supplemental group `54817` (`group_add: ["54817"]`) to services accessing `mcp_shared`.
- Add regression tests verifying production Compose non-root execution, supplemental group wiring, and Dockerfile mount-directory ownership; run the Docker storage/non-root smoke tests.
- Document offline ownership migration for existing persistent volumes in `upgrade-notes/unreleased/`.

### Non-goals

- Do not remove `user: "0"` from dev Compose stacks (`compose.fullapp.dev.yml`) or change `docker/preview/Dockerfile`.
- Do not introduce automatic startup `sudo chown -R` over persistent volumes (prohibited by `#8842` / `docker/README.md`).

## Implementation Plan

### Phase 1: Production Dockerfile mount-point and cache ownership

- Pre-create `/tmp/init-marker`, `/run/mcp-shared` (`1001:54817`, `0750`), and `/app/node_modules/.cache` for `omuser` in `Dockerfile` (`runner` stage) without recursive chowns over `.mercato` or `node_modules`.
- Pre-create `/tmp/init-marker` and `/run/mcp-shared` (`1001:54817`, `0750`) for `omuser` in `packages/create-app/template/Dockerfile` (`runner` stage).

### Phase 2: Production Compose non-root services and upgrade note

- Remove `user: "0"` from `app` and `mcp` and add `group_add: ["54817"]` where `mcp_shared` is mounted in `starters/docker/compose.fullapp.yml` and sync `docker-compose.fullapp.yml` byte-for-byte.
- Remove `user: "0"` from `app` and `mcp` and add `group_add: ["54817"]` to `mcp` in `packages/create-app/template/docker-compose.fullapp.yml`.
- Add an operator upgrade note in `upgrade-notes/unreleased/` covering one-time offline `chown` of existing persistent volumes (`attachments_storage`, `init_marker`, `mcp_shared`).

### Phase 3: Regression tests and verification

- Add assertions in `scripts/__tests__/dockerfile-runtime-copy.test.mjs` and `scripts/__tests__/docker-production-runtime.test.mjs` (and verify `docker/tests/storage-init-smoke.mjs` + non-root Compose volume/group smoke behavior).

## Risks

- Existing production deployments upgrading from `user: "0"` have `root:root`-owned files in persisted `attachments_storage`, `init_marker`, and `mcp_shared` named volumes; they must run the offline `chown` documented in the upgrade note before restarting, or startup will fail with `EACCES`.
- `docker-compose.fullapp.yml` must remain byte-identical to `starters/docker/compose.fullapp.yml` (plus its 4-line backcompat header), enforced by `scripts/__tests__/root-compose-backcompat.test.mjs`.

## Progress

PR: #14706

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Production Dockerfile mount-point and cache ownership

- [x] 1.1 Prepare non-root mount directories and cache ownership in root `Dockerfile` — c3a6fd6420e
- [x] 1.2 Prepare non-root mount directories in `packages/create-app/template/Dockerfile` — c3a6fd6420e

### Phase 2: Production Compose non-root services and upgrade note

- [x] 2.1 Remove `user: "0"` and add `group_add` in `starters/docker/compose.fullapp.yml` and `docker-compose.fullapp.yml` — 8f212d4b390
- [x] 2.2 Remove `user: "0"` and add `group_add` in `packages/create-app/template/docker-compose.fullapp.yml` — 8f212d4b390
- [x] 2.3 Add operator upgrade note in `upgrade-notes/unreleased/` — 314891ebbd7

### Phase 3: Regression tests and verification

- [x] 3.1 Add unit/static tests and verify Docker non-root startup smoke checks — 28b4397a2a6
