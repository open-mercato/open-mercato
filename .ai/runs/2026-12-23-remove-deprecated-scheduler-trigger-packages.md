# Execution Plan: Remove Deprecated `scheduler-trigger-*` Packages and Legacy Aliases

Source doc: .ai/specs/2026-12-07-scheduler-trigger-providers.md
Branch: `feat/remove-deprecated-scheduler-trigger-packages`
Date: 2026-12-23

## Goal

Remove the deprecated `@open-mercato/scheduler-trigger-bullmq` and `@open-mercato/scheduler-trigger-postgres` compatibility packages, remove legacy `OM_SCHEDULER_TRIGGER_PROVIDER` package-name aliases (`earliest-removal=0.12.0`, deprecated in `v0.11.0`, `main` is now `0.12.0`), clean up all active repository references, and add a removal upgrade-note fragment.

## Scope

- Delete workspace compatibility packages `packages/scheduler-trigger-bullmq/` and `packages/scheduler-trigger-postgres/` and remove their entries from `yarn.lock`.
- Remove `legacySchedulerProviderIds` and its references from `packages/scheduler/src/trigger-provider/runtime.ts`, and remove legacy `@open-mercato/scheduler-trigger-*` checks from `packages/scheduler/src/modules/scheduler/api/jobs/[id]/executions/route.ts` and `packages/scheduler/src/modules/scheduler/lib/nextRunSync.ts` (keeping `@open-mercato/scheduler-provider-*` and canonical `open-mercato/*` IDs working).
- Update scheduler unit tests (`packages/scheduler/src/trigger-provider/__tests__/runtime.test.ts`, `packages/scheduler/src/modules/scheduler/__tests__/external-scheduler-routing.test.ts`, `packages/scheduler/src/modules/scheduler/lib/__tests__/nextRunSync.test.ts`) to cover canonical IDs and verify legacy aliases are rejected with `not_registered`.
- Clean up remaining active references in `Dockerfile`, `docker/scripts/dev-entrypoint.sh`, `.github/workflows/ci.yml`, `scripts/agents-md-coverage-allowlist.json`, `scripts/jest-typescript-resolver.cjs`, `apps/docs/__tests__/gdpr-no-outbound-packages.json`, `apps/docs/docs/deployment/gdpr/sub-processors.mdx`, `apps/docs/docs/enterprise/overview.mdx`, and `packages/enterprise/README.md`.
- Add removal upgrade-note fragment in `upgrade-notes/unreleased/2026-12-23-remove-scheduler-trigger-packages.md`.

## Non-goals

- Do NOT touch `newrelic` / `newrelic.js` or any unrelated `yarn.lock` entries (handled in a parallel PR).
- Do NOT touch other `@deprecated` cleanups in `core`, `shared`, `ui`, `telemetry`, or `workflows`.
- Do NOT modify historical release records (`upgrade-notes/versions/0.10.0-to-0.11.0.md`, `.ai/skills/om-auto-upgrade-0.10.0-to-0.11.0/SKILL.md`, `.ai/runs/*`, `.ai/qa/batches/*`, or `.ai/specs/*`).
- Do NOT alter database schema, migrations, or canonical `open-mercato/local`, `open-mercato/bullmq`, `open-mercato/postgres` trigger provider contracts.

## Implementation Plan

### Phase 1: Remove deprecated compatibility packages and legacy aliases

- Delete `packages/scheduler-trigger-bullmq/` and `packages/scheduler-trigger-postgres/`, and remove only their two workspace blocks from `yarn.lock`.
- Remove `legacySchedulerProviderIds` from `packages/scheduler/src/trigger-provider/runtime.ts` and clean up legacy package-name checks in `packages/scheduler/src/modules/scheduler/api/jobs/[id]/executions/route.ts` and `packages/scheduler/src/modules/scheduler/lib/nextRunSync.ts`.
- Update scheduler unit tests so legacy `@open-mercato/scheduler-trigger-*` imports/aliases are removed and explicitly tested as unregistered (`not_registered`), while canonical IDs and `@open-mercato/scheduler-provider-*` package names remain verified.

### Phase 2: Clean up repository infrastructure, scripts, and documentation

- Remove `scheduler-trigger-bullmq` and `scheduler-trigger-postgres` references from `Dockerfile`, `docker/scripts/dev-entrypoint.sh`, `.github/workflows/ci.yml`, `scripts/agents-md-coverage-allowlist.json`, and `scripts/jest-typescript-resolver.cjs`.
- Remove stale entries from `apps/docs/__tests__/gdpr-no-outbound-packages.json`, `apps/docs/docs/deployment/gdpr/sub-processors.mdx`, and update package names in `apps/docs/docs/enterprise/overview.mdx` and `packages/enterprise/README.md` to `@open-mercato/scheduler-provider-postgres`.

### Phase 3: Add upgrade note and run validation

- Add `upgrade-notes/unreleased/2026-12-23-remove-scheduler-trigger-packages.md` documenting removal of the compatibility packages and migration of `OM_SCHEDULER_TRIGGER_PROVIDER` to `open-mercato/bullmq` and `open-mercato/postgres`.
- Run `node scripts/check-deprecations.mts`, package builds, typecheck, GDPR docs check, agents-md coverage check, and unit tests.

## Risks

- **Lockfile drift / parallel PR conflict:** Touching unrelated `yarn.lock` entries could conflict with the parallel `newrelic` removal PR. Mitigation: verify `git diff yarn.lock` only removes the two `@open-mercato/scheduler-trigger-*` workspace stanzas and run `yarn install --immutable` to prove lockfile integrity.
- **Downstream apps still referencing old package names or selectors:** Mitigated by the full `v0.11.0` deprecation window (`earliest-removal=0.12.0`), explicit `not_registered` error behavior, and the `upgrade-notes/unreleased/` migration fragment.

## Progress

PR: #14128

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Remove deprecated compatibility packages and legacy aliases

- [x] 1.1 Remove scheduler-trigger-bullmq and scheduler-trigger-postgres packages and lockfile entries — e3de1e87219
- [x] 1.2 Remove legacySchedulerProviderIds and legacy provider checks in scheduler runtime and tests — 46d0b34bc09

### Phase 2: Clean up repository infrastructure, scripts, and documentation

- [x] 2.1 Remove scheduler-trigger-* references from Docker, CI, Jest resolver, and allowlist scripts — c40809d47db
- [x] 2.2 Remove scheduler-trigger-* references from GDPR registry and documentation — e73f9f977e9

### Phase 3: Add upgrade note and run validation

- [x] 3.1 Add removal upgrade-note fragment in upgrade-notes/unreleased/ — f702f92e2c2
- [x] 3.2 Run deprecation check, repo guards, builds, typecheck, and tests — f702f92e2c2
