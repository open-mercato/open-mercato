# Execution Plan: Stabilize CI at Root Causes

**Date:** 2026-12-18
**Branch:** `fix/stabilize-ci-root-causes`
**Base:** `main`
**Engine:** `om-auto-create-pr (steps: 7, --loop: no)`

## Goal

Eliminate the root causes behind the failing and 100%-recurring flaky CI tests observed across recent `main` full-suite runs (`50301907744`, `50318988389`, `50323031418`, and `50322275491`), and verify the stabilization PR against the full CI suite via the `ci-full` label.

## Scope

### In scope
1. **WMS optimistic-lock unit test race** (`packages/core/src/modules/wms/components/backend/__tests__/CompletePutawayTaskDialog.test.tsx`): broke `main` in run `50318988389` (`@open-mercato/core#test`) because the retry click fired while `submitting` was still `true` (button disabled) before the first 409 submission settled, and `retryLastMutation` invoked `capturedOperation()` outside `act(...)`.
2. **Company detail v2 tab-bounce race** (`packages/core/src/modules/customers/backend/customers/companies-v2/[id]/page.tsx`, unit test, and `TC-CRM-8603.spec.ts`): `useEffect` synced `activeTab` from `searchParams` with raw `injectedTabIds` and `isDealsAccessReady` in its dependency list, bouncing a user-selected `activity-log` tab back to `deals` while `router.replace('?tab=activity-log')` was still in flight. This unmounted `MiniWeekCalendar` mid-read in `TC-CRM-8603` (`companies empty at 1440px`, failing attempt 1 in both `50301907744` and `50318988389`).
3. **Isolated-schema worker global-state leaks** (`TC-AI-PENDING-CLAIM-002.spec.ts` and `TC-ATT-STRUCT-011.spec.ts`): both failed attempt 1 in 3/3 consecutive `main` runs (`50301907744`, `50318988389`, `50323031418`) whenever an earlier test in the same Playwright worker bootstrapped the app runtime:
   - `TC-AI-PENDING-CLAIM-002.spec.ts` checks a synthetic feature `'fixture.write'`, which `authorizeFeatures` denies once `enabledModulesRegistry` is populated (`'fixture'` is not an enabled module).
   - `TC-ATT-STRUCT-011.spec.ts` creates an isolated schema with `search_path=${schema}` without `encryption_maps`, so `findWithDecryption` throws `TableNotFoundException: relation "encryption_maps" does not exist` once global encryption is initialized.
4. **Flaky integration test timing & atomic measurement**:
   - `TC-CRM-11463-close-date-filter-polish-layout.spec.ts` (flaky in `50301907744`, `50323031418`, `50322275491`): measures popover and child bounding boxes in separate RPC round-trips across frames while async filter chips shift the trigger. Measure all rects atomically in one `evaluate` inside `expect.poll`.
   - `TC-CHANNEL-SYSEMAIL-002.spec.ts` (failed both attempt 1 and retry 1 in `50322275491`) plus its 2 sibling cold-bootstrap specs lacking a timeout (`TC-AI-ACTIONS-SCOPE-012-transformed-attachments.spec.ts`, `TC-CRM-12644-exists-tasks.spec.ts`; `TC-PRIVACY-005.spec.ts` already configures 90s via `test.describe.configure`) calling `bootstrapFromAppRoot` inside `test(...)` under the 20s default timeout: give them an explicit bootstrap-safe timeout.
   - `TC-PROM-083-codes-backend-ui.spec.ts` (flaky in `50301907744`): fills the controlled search input immediately after `domcontentloaded` before React hydration/initial list load completes, allowing hydration to reset the input value while page 1 already displays the new code.
5. **Broken upgrade-notes anchor on `main`** (`scripts/__tests__/check-upgrade-notes-fragments.test.mjs`, failed `test` job `155320867204` in run `50347563752`): commit `c571921397` (`#12996`) linked `upgrade-notes/security-exceptions/2026-12-17-sync-excel-attachment-protection.md:13` to `.ai/specs/2026-10-01-attachment-access-resolvers.md#historical-sync-excel-upload-protection-8763` without adding the `### Historical Sync Excel upload protection (#8763)` heading above the new paragraph.

### Non-goals
- Separate nightly workflows outside `ci.yml` (`preset-boot.yml`, `audit.yml`).
- Unreproduced one-off infrastructure timeouts (`TC-INT-002`, `TC-STAFF-10685`, `TC-GUIDED-TOURS-STANDALONE-002`, `TC-DBUSAGE-002`) without a verified deterministic root cause.
- Any unrelated refactoring or public contract changes.

## Implementation Plan

### Phase 1: Unit test & UI race fixes
- **1.1** Fix the submit-button re-enable wait and `act(...)` wrapping in `CompletePutawayTaskDialog.test.tsx`.
- **1.2** Fix the tab-sync `useEffect` bounce in `companies-v2/[id]/page.tsx` by memoizing the resolved primitive URL tab, add a unit test covering async `injectedTabs` / `isDealsAccessReady` settlement after a tab switch, and guard `initialDates` length in `TC-CRM-8603.spec.ts`.

### Phase 2: Worker-global-state isolation in isolated-schema integration specs
- **2.1** Replace synthetic `'fixture.write'` in `TC-AI-PENDING-CLAIM-002.spec.ts` with a real enabled `ai_assistant` ACL feature (`ai_assistant.pending_actions.approve`) and surface any early executor result in the failure diagnostic.
- **2.2** Provision `encryption_maps` in the isolated schema of `TC-ATT-STRUCT-011.spec.ts` so `findWithDecryption` never fails when an earlier test in the same worker initialized encryption.

### Phase 3: Integration test timing & measurement stability
- **3.1** Measure popover and footer child geometry atomically in a single `evaluate` inside `expect.poll` in `TC-CRM-11463-close-date-filter-polish-layout.spec.ts`.
- **3.2** Add explicit `test.setTimeout(90_000)` to `TC-CHANNEL-SYSEMAIL-002.spec.ts` and its 3 sibling in-test `bootstrapFromAppRoot` specs.
- **3.3** Wait for initial list hydration and verify the controlled search input value before asserting the `?search=` URL sync in `TC-PROM-083-codes-backend-ui.spec.ts`.

## Risks
- Low blast radius: the only production code change is memoizing `resolvedUrlTab` in `companies-v2/[id]/page.tsx`, matching `deals/[id]/page.tsx` and preserving deep-link and `canViewDeals=false` redirect behavior.
- All integration fixes preserve every original assertion and tighten determinism without weakening coverage.

## Progress
PR: #13157

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Unit test & UI race fixes

- [x] 1.1 Fix submit re-enable race and act wrapping in CompletePutawayTaskDialog.test.tsx — c29f2af984
- [x] 1.2 Fix companies-v2 tab sync bounce and add regression test — dff465fef8

### Phase 2: Worker-global-state isolation in isolated-schema integration specs

- [x] 2.1 Use enabled ai_assistant feature in TC-AI-PENDING-CLAIM-002.spec.ts — cb57d45f49
- [x] 2.2 Provision encryption_maps in isolated schema of TC-ATT-STRUCT-011.spec.ts — 2f301e946c

### Phase 3: Integration test timing & measurement stability

- [x] 3.1 Measure popover and footer rects atomically in TC-CRM-11463-close-date-filter-polish-layout.spec.ts — a97af32850
- [x] 3.2 Add explicit bootstrap timeout to in-test bootstrapFromAppRoot integration specs — f826c6a082
- [x] 3.3 Wait for hydration before search input fill in TC-PROM-083-codes-backend-ui.spec.ts — f80e0a2db1
- [x] 3.4 Restore #historical-sync-excel-upload-protection-8763 heading anchor in attachment-access-resolvers spec — 7721ec2bda
