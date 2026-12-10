# Execution Plan: Forward `AUDIT_LOGS_*` Environment Variables in Docker Compose

## Goal

Forward all `AUDIT_LOGS_*` retention and pending-operation environment variables consistently to both the `app` and `mcp` services in the fullapp Docker Compose files via a shared YAML anchor (`x-audit-logs-environment`), preventing silent `.env` drops and multi-process retention split-brain.

## Scope

- `starters/docker/compose.fullapp.yml` & `docker-compose.fullapp.yml` (root backcompat duplicate)
- `starters/docker/compose.fullapp.dev.yml` & `docker-compose.fullapp.dev.yml` (root backcompat duplicate)
- `packages/create-app/template/docker-compose.fullapp.yml` & `packages/create-app/template/docker-compose.fullapp.dev.yml`
- `scripts/__tests__/fullapp-compose-runtime-env.test.mjs`

### Non-goals

- Do NOT modify `packages/core/src/modules/audit_logs/` runtime code.
- Do NOT modify `apps/docs/docs/user-guide/audit-logs.mdx`, `apps/docs/docs/framework/ai-assistant/mcp.mdx`, or `.env.example`.
- Do NOT move `access_logs` rotation to a scheduled worker.

## Implementation Plan

### Phase 1: Forward `AUDIT_LOGS_*` in Docker Compose

- Add `x-audit-logs-environment: &audit-logs-environment` with empty defaults (`:-`) for `AUDIT_LOGS_CORE_RETENTION_DAYS`, `AUDIT_LOGS_NON_CORE_RETENTION_HOURS`, `AUDIT_LOGS_CORE_RESOURCE_KINDS_EXTRA`, `AUDIT_LOGS_ROTATE_INTERVAL_MS`, and `AUDIT_LOGS_MAX_PENDING`, plus an inline YAML comment explaining why `app` and `mcp` must share identical settings.
- Merge `*audit-logs-environment` alongside `*tenant-encryption-environment` / `*kms-driver-environment` in both `app` and `mcp` services in `starters/docker/compose.fullapp.yml` and `starters/docker/compose.fullapp.dev.yml`, and regenerate the root `docker-compose.fullapp*.yml` duplicates.
- Apply the same anchor and service merges to `packages/create-app/template/docker-compose.fullapp.yml` and `packages/create-app/template/docker-compose.fullapp.dev.yml`.

### Phase 2: Regression Tests & Validation

- Extend `scripts/__tests__/fullapp-compose-runtime-env.test.mjs` to assert that `app` and `mcp` in all fullapp compose files receive identical `AUDIT_LOGS_*` forwarding with blank defaults (`:-`), and verify `docker compose config --format json` resolves multi-anchor YAML merges cleanly.
- Run Compose unit tests and the repository validation gate.

## Risks

- YAML multi-anchor merge (`<<: [*anchor1, *anchor2]`) syntax must be accepted by Docker Compose v2/v5 and preserve all keys from both anchors; verified via `docker compose config --format json`.

## Progress

PR: #12144

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Forward AUDIT_LOGS_* in Docker Compose

- [x] 1.1 Update starters/docker and root fullapp compose files — ce6d680130
- [x] 1.2 Update create-app template fullapp compose files — 8f13595435

### Phase 2: Regression Tests & Validation

- [x] 2.1 Extend Compose runtime env regression tests — 528d00bc1b
- [x] 2.2 Run Compose tests and validation gate — verified via `node --test` and `docker compose config --format json`
