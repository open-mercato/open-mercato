# Execution Plan: Group 13 Communications, AI Assistant, Workflows & Platform Bug Fixes

## Goal

Consolidate 13 validated `open-mercato-maintenance[bot]` bugfix PRs (covering 13 open issues across Communications, Channels, Messages, Inbox Ops, AI Assistant, Workflows, Entities, CLI, and Customer Accounts) into one clean, reconciled, merge-ready PR against `main`.

## Scope

- **Phase 1 — Communications, Channels, Messages & Inbox Ops (5 PRs):**
  - `#10879` (`Closes #8128`) — `tillio`: acknowledge completed concurrent operator detaches.
  - `#10564` (`Closes #7914`) — `inbox_ops`: preserve action transition integrity while keeping `main`'s `runRouteMutationGuards` and `guardResult.modifiedPayload` re-validation inside transactions (`runAfterSuccess` after commit).
  - `#10571` (`Closes #9822`) — `messages` / `cli`: keep preview loaders out of browser bundles via `.client.ts` entrypoints while preserving `previewRequiredFeatures` and server-only `loadAuthorizedPreview`.
  - `#12366` (`Closes #12275`) — `communication_channels`: preserve shared mail on disconnect, polish submitting label when `removing=true`, and regenerate routes.
  - `#12505` (`Closes #8279`) — `channel-discord`: deduplicate concurrent auto-replies.
- **Phase 2 — AI Assistant & Workflows (4 PRs):**
  - `#10863` (`Closes #9698`, `Closes #11007`) — `ai-assistant` / `ui`: align pending mutation preview and execution, preserving `RawToolPreviewRefusal` and `expectedStatus` / `resolvedByUserId` on `repo.setStatus` (dropping stray `tsconfig.json`, `.ai/lessons.md`, `.ai/runs/*`).
  - `#12000` (`Closes #11969`) — `workflows` / `ai-assistant`: preview AI workflow changes before approval.
  - `#12012` (`Refs #11970`) — `ai-assistant`: record failed approval outcomes with `expectedStatus: 'executing'` and `resolvedByUserId`.
  - `#12217` (`Closes #12062`) — `workflows`: refuse unresolved agent input (only `workflows` files; `JsonDisplay` and app/template i18n already on `main`).
- **Phase 3 — Entities, CLI, Customer Accounts & Test Stability (4 PRs):**
  - `#11832` (`Closes #11757`) — `entities`: enforce static custom-field select options.
  - `#10415` (`Closes #10217`) — `cli`: redact production superadmin password in init summary, handle demo-user production password redaction, and place upgrade note under `upgrade-notes/unreleased/`.
  - `#12112` (`Closes #12086`) — `cli` / `customers`: stabilize task compatibility-edit coverage.
  - `#8757` (`Closes #8736`) — `customer_accounts`: serialize role deletion and assignments via `customerRoleLock`, reconciled with `main`'s selected-org scoping (`f057c1e353`), invitation ownership (`3394043d8f`), and `portalRoleGuard` (`358fac1b23`).

### Non-goals

- Do not commit original PRs' `.ai/runs/*`, `.ai/lessons.md`, `UPGRADE_NOTES.md`, or `BACKWARD_COMPATIBILITY.md` edits.
- Do not touch design-system governance files or add database migrations.
- Do not close any of the 13 superseded PRs during this run.

## Implementation Plan

1. **Phase 1**: Port `#10879`, `#10564`, `#10571`, `#12366`, `#12505`; run `yarn generate` and targeted tests for `tillio`, `channel-discord`, `cli`, and `core` touched modules.
2. **Phase 2**: Port `#10863`, `#12000`, `#12012`, `#12217`; run targeted tests for `ai-assistant`, `ui`, and `core/workflows`.
3. **Phase 3**: Port `#11832`, `#10415`, `#12112`, `#8757`; run targeted tests for `shared`, `core/entities`, `cli`, and `core/customer_accounts`.
4. **Phase 4**: Run the full validation gate from `.ai/agentic.config.json`, refresh PR body & labels, run `om-auto-review-pr --autofix`, post summary and flip PR to ready.

## Risks

- Reconciling older diffs against newer `origin/main` commits in `inbox_ops`, `message-objects`, `ai-assistant`, `cli`, and `customer_accounts` requires careful manual merge rather than blind patch application.
- Generated files (`yarn generate`) must be clean and consistent after `messages` and `communication_channels` changes.
- Broad cross-package changes require full `typecheck`, `i18n:*`, `test`, and `build:app` verification.

## Progress

PR: #12773

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Communications, Channels, Messages & Inbox Ops

- [x] 1.1 Port #10879 (tillio: acknowledge completed concurrent operator detaches) — d713d40843
- [x] 1.2 Port #10564 (inbox_ops: preserve action transition integrity) — 4677776321
- [x] 1.3 Port #10571 (messages / cli: keep preview loaders out of browser bundles) — d1a42ded2b
- [x] 1.4 Port #12366 (communication_channels: preserve shared mail on disconnect) — 4a7e6c66b6
- [x] 1.5 Port #12505 (channel-discord: deduplicate concurrent auto-replies) — 91097f6bb8

### Phase 2: AI Assistant & Workflows

- [x] 2.1 Port #10863 (ai-assistant / ui: align pending mutation preview and execution) — db50a682ce
- [x] 2.2 Port #12000 (workflows / ai-assistant: preview AI workflow changes before approval) — da2fff610d
- [x] 2.3 Port #12012 (ai-assistant: record failed approval outcomes) — 38547f17ca
- [x] 2.4 Port #12217 (workflows: refuse unresolved agent input) — 0db296f69a

### Phase 3: Entities, CLI, Customer Accounts & Test Stability

- [x] 3.1 Port #11832 (entities: enforce static custom-field select options) — 6deab3813e
- [x] 3.2 Port #10415 (cli: redact production superadmin password in init summary) — f436a12791
- [x] 3.3 Port #12112 (cli / customers: stabilize task compatibility-edit coverage) — f2492af3f6
- [x] 3.4 Port #8757 (customer_accounts: serialize role deletion and assignments) — 226b2d7aa4

### Phase 4: Full Validation Gate & Authoritative Code Review

- [x] 4.1 Run full validation gate and om-auto-review-pr --autofix — 7b2c08bc0f, 205b9a8db2
