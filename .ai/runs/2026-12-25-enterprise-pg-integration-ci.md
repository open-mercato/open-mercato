# Execution Plan: Wire `@open-mercato/enterprise` Postgres integration tests into CI

- **Issue:** #14323
- **Branch:** `feat/enterprise-pg-integration-ci`
- **Base:** `main`
- **Engine:** `om-auto-create-pr (steps: 6, --loop: no)`

## Goal

Wire `@open-mercato/enterprise` Postgres integration tests (`OM_PG_INTEGRATION=1`) into the `documents-multi-instance` CI job and CI scope configuration so enterprise Postgres suites execute in CI instead of being silently skipped.

## Scope

- **`packages/enterprise/package.json`**: Add a `test:pg-integration` script following sibling packages' `cross-env OM_PG_INTEGRATION=1 jest --config jest.config.cjs --runInBand ...` convention, covering all existing `OM_PG_INTEGRATION=1` Postgres suites (`agent_orchestrator`, `backups`, `data_exit`, `security`) and module migration integration tests (`src/modules/.+/migrations/.+\.integration\.test\.ts$`, which covers PR #14316's `Migration20261224120000_drop_agent_run_sessions.integration.test.ts` once merged).
- **`.github/workflows/ci.yml`**: Add a step to `documents-multi-instance` running `yarn workspace @open-mercato/enterprise test:pg-integration`, gated on `@open-mercato/enterprise` in `SCOPE_PACKAGES` (failing open on `,,` or `,all,`).
- **`.github/ci-scope.json`**: Register `@open-mercato/enterprise` in `packageScopedJobs.documents-multi-instance.packages` and list every enterprise module covered or imported by the suite under `packageScopedJobs.documents-multi-instance.modules["@open-mercato/enterprise"]`.
- **`scripts/__tests__/resolve-ci-scope.test.ts`**: Add assertions verifying the enterprise CI step gating and that `documents-multi-instance` enterprise modules cover every enterprise module selected or imported by `@open-mercato/enterprise`'s `test:pg-integration` script.

### Non-goals

- Do not modify `Migration20261224120000_drop_agent_run_sessions.integration.test.ts` (still pending in PR #14316).
- Do not include unrelated `OM_ROTATION_TEST_DATABASE_URL` or `OM_AGENT_PRIVACY_TEST_DATABASE_URL` tests that require separate external database provisioning outside `OM_PG_INTEGRATION=1` testcontainers.
- Do not change production runtime code or enterprise module behavior.

## Implementation Plan

### Phase 1: Enterprise Postgres integration script and local verification

- Add `test:pg-integration` to `packages/enterprise/package.json`.
- Execute `yarn workspace @open-mercato/enterprise test:pg-integration` locally against real Postgres (testcontainers/Docker) to verify all selected tests run (none skipped) and pass within the job's time budget.

### Phase 2: CI workflow, scope config, and scope tests

- Add the enterprise step to `documents-multi-instance` in `.github/workflows/ci.yml`.
- Update `.github/ci-scope.json` with `@open-mercato/enterprise` and its covered modules.
- Update `scripts/__tests__/resolve-ci-scope.test.ts` and verify `node --test scripts/__tests__/resolve-ci-scope.test.ts` passes.

### Phase 3: Validation, review, and PR finalization

- Run configured validation checks, refresh PR body and labels, run `om-auto-review-pr --autofix`, post run summary, and flip PR to ready.

## Risks

- One or more existing `OM_PG_INTEGRATION=1` suites in `packages/enterprise` (previously skipped in CI) could be stale, slow, or broken against current code; Phase 1 local execution against real Postgres will verify each suite before wiring CI.
- `documents-multi-instance` currently has `timeout-minutes: 15`; verify total runtime of the enterprise Postgres suite fits comfortably within the job timeout (and adjust if needed).
- Editing `.github/workflows/ci.yml` and `.github/ci-scope.json` triggers the full CI suite on the PR itself, which will also prove the new step runs and passes on GitHub Actions.

## Progress

PR: #14324

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Enterprise Postgres integration script and local verification

- [x] 1.1 Add `test:pg-integration` script to `packages/enterprise/package.json` — 061aa2fea9a
- [x] 1.2 Verify `@open-mercato/enterprise` Postgres integration suites execute and pass against real Postgres — 081da1f231a

### Phase 2: CI workflow, scope config, and scope tests

- [x] 2.1 Add `@open-mercato/enterprise` Postgres step to `documents-multi-instance` in `.github/workflows/ci.yml` — b5ce50f2127
- [x] 2.2 Register `@open-mercato/enterprise` and covered modules in `.github/ci-scope.json` — 628784fb1d5
- [x] 2.3 Add enterprise coverage and gating assertions in `scripts/__tests__/resolve-ci-scope.test.ts` — b1ce1f03c89

### Phase 3: Validation, review, and PR finalization

- [x] 3.1 Run validation gate, normalize labels, and complete `om-auto-review-pr` pass — edad9359d88
