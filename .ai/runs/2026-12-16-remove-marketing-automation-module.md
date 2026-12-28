# Execution Plan — Remove `marketing_automation` Module from Core Repository

**Date:** 2026-12-16
**Branch:** `feat/remove-marketing-automation-module`
**Base:** `main`
**Owner:** `pkarw`

## Goal

Remove the unshipped Phase 1a `@open-mercato/marketing-automation` module (`packages/marketing-automation`) and all of its app, template, Docker, ESLint, i18n, docs, spec, and baseline/inventory references from the core repository while preserving the general-purpose platform features that landed alongside PR `#9801`.

## Scope

- Remove `packages/marketing-automation/` and its workspace lockfile entries (`yarn.lock`).
- Remove `marketing_automation` registration, dependency, and `OM_ENABLE_MARKETING_AUTOMATION` env entries from `apps/mercato/{package.json,src/modules.ts,.env.example}` and `packages/create-app/template/{package.json.template,src/modules.ts,.env.example}`.
- Remove `packages/marketing-automation` references from `Dockerfile` and `eslint.ds.config.mjs`.
- Remove the 6 `auth.acl.features.marketing_automation.*` keys from `packages/core/src/modules/auth/i18n/{de,en,es,ko,pl}.json`.
- Remove the `marketing_automation` section and update the notification count in `apps/docs/docs/framework/modules/notification-delivery.mdx`.
- Remove `marketing-automation` entries from `scripts/agents-md-budget.baseline.json`, `scripts/agents-md-coverage-allowlist.json`, and `scripts/i18n-baseline.json`.
- Remove marketing-automation specs/docs/run-note added in `#9801` (`.ai/specs/2026-09-28-marketing-automation-*.md`, `.ai/specs/2026-10-01-marketing-journey-exit-criteria.md`, `.ai/specs/2026-10-02-marketing-automation-phased-delivery.md`, `.ai/specs/supporting/2026-10-02-phase-dependency-analysis.py`, `.ai/docs/marketing-automation-lessons.md`, `.ai/runs/2026-10-23-marketing-automation-phase-1a-schema.md`, and their index rows in `.ai/specs/README.md`).
- Regenerate `packages/shared/src/lib/db/tableInventory.generated.ts` via `node scripts/generate-rls-table-inventory.mjs`.

## Non-goals

- Do NOT revert general platform capabilities bundled in `#9801`: `HelpTip.tsx`, `CrudForm`/`SectionHeader` `help` props, `CustomDataSection`/`useCustomFieldDefs` localization, `DevRuntimeReporter` benign `ResizeObserver` filter, `ui.helpTip.ariaLabel` i18n keys, `SendEmailOptions.headers` + `channel_resend`/`system-email` header forwarding, or `optionalRequires` test coverage.
- Do NOT touch unrelated `marketing_consents` test fixtures (`packages/cli`, `packages/create-app`, `packages/shared`) or `design_system` gallery marketing demos/Storybook checks.

## Risks

- `marketing_automation` was OFF by default (`OM_ENABLE_MARKETING_AUTOMATION=false`), schema-only (Phase 1a), and never shipped in any release tag (`v0.10.1` predates `#9801`), so there is no released backward-compatibility surface.
- Removing a workspace package affects `yarn.lock`, `tableInventory.generated.ts`, `notification-delivery.mdx` count assertions, `template:sync`, and i18n/AGENTS baselines — all verified via the full validation gate and repo-wide guards.

## Implementation Plan

### Phase 1: Remove package and app/template wiring

- Remove `packages/marketing-automation/`, app/template registrations, `Dockerfile`, `eslint.ds.config.mjs`, and refresh `yarn.lock`.

### Phase 2: Clean auth i18n, docs, specs, and generated/baseline inventories

- Remove auth ACL i18n keys, `notification-delivery.mdx` section/count, baseline/allowlist entries, marketing-automation specs/docs, and regenerate `tableInventory.generated.ts`.

### Phase 3: Full validation, review, and PR finalization

- Run the full configured validation gate (`validation.commands`) plus `notification-registry.test.mjs`, `tenant-table-inventory.test.mjs`, `template:sync`, `agents:check-budget`, and `repo-wide-guards.mjs`.
- Run `om-auto-review-pr`, apply any fixes, finalize labels/body/summary, flip to ready, and clean up the worktree.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Remove package and app/template wiring

- [x] 1.1 Remove packages/marketing-automation and app/template/Docker/ESLint wiring — `3f25369ef7`
- [x] 1.2 Refresh yarn.lock and install workspace dependencies — `3f25369ef7`

### Phase 2: Clean i18n, docs, specs, and baselines

- [x] 2.1 Remove marketing_automation auth i18n, notification docs, baselines, and specs — `3f25369ef7`
- [x] 2.2 Rebuild packages and regenerate RLS table inventory — `7a3ed93be3`

### Phase 3: Validate, review, and finalize

- [ ] 3.1 Run full validation gate and repo-wide guard tests
- [ ] 3.2 Run om-auto-review-pr and address any findings
