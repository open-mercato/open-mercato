# Remove deprecated legacy upgrade-actions bridges

Source doc: `.ai/specs/2026-11-30-optional-upgrade-actions-runtime.md`

## Goal

Remove the deprecated legacy `configs` and `ui` upgrade-actions compatibility bridges (shipped deprecated in `v0.11.0`, `earliest-removal=0.12.0`), decouple `@open-mercato/upgrade-actions` from them, prune stale deprecation allowlist entries, and add an `upgrade-notes/unreleased/` removal fragment.

## Scope

### In scope
- `packages/core/src/modules/configs/api/openapi.ts`: remove `upgradeActionSchema`, `upgradeActionsListResponseSchema`, `executeUpgradeActionRequestSchema`, `executeUpgradeActionResponseSchema` (`earliest-removal=0.12.0`).
- `packages/core/src/modules/configs/api/upgrade-actions/route.ts` and `__tests__/route.test.ts`: remove deprecated `/api/configs/upgrade-actions` route (shipped `deprecated: true` in `v0.11.0`).
- `packages/core/src/modules/configs/lib/upgrade-actions-contract.ts`: remove internal re-export bridge used only by the removed `configs` files.
- `packages/core/src/modules/configs/services/upgradeActionsService.ts`: remove deprecated service bridge (all exports `@deprecated` in `v0.11.0`).
- `packages/core/src/modules/configs/lib/upgrade-actions.ts`: remove `@deprecated` exports (`upgradeActions`, `actionsUpToVersion`, `findUpgradeAction`) and compatibility bridge import; keep `compareVersions` and the type re-exports (which were not tagged `@deprecated` in `v0.11.0`) and tag them `@deprecated` with `earliest-removal=0.13.0` for safe future removal.
- `packages/shared/src/modules/upgrade-actions-compatibility.ts`: remove internal compatibility registry used only by the removed bridges.
- `packages/shared/src/modules/upgrade-actions-http.ts`: keep intact (still actively re-exported by `@open-mercato/upgrade-actions/modules/upgrade_actions/api/contract` and never deprecated).
- `packages/ui/src/backend/AppShell.tsx`: remove `canManageUpgradeActions` prop (`earliest-removal=0.12.0`) and dead `layoutTopInjectionContext` wiring.
- `packages/ui/src/backend/upgrades/UpgradeActionBanner.tsx`: remove deprecated banner shim (`earliest-removal=0.12.0`).
- `packages/upgrade-actions/`: move `compareVersions` into `lib/upgrade-actions.ts`, replace `legacyUpgradeActions` with a local array, remove `di.ts`, remove `backend:upgrade-actions:legacy-banner` from `widgets/injection-table.ts`, and remove dead `canManageUpgradeActions` check from `widgets/injection/banner/widget.tsx`.
- Update unit tests, integration tests, and `apps/docs/docs/framework/modules/configs.mdx` referencing the removed legacy route/prop/exports.
- Prune `scripts/deprecation-allowlist.json` via `node scripts/check-deprecations.mts --prune`.
- Add removal upgrade-note fragment in `upgrade-notes/unreleased/`.

### Non-goals
- Other `@deprecated` cleanups in `core` (`customers`, `auth`, `communication_channels`, `payment_gateways`, `data_sync`, `sales`, `workflows`), `shared/modules/{search,vector}.ts`, `scheduler*`, `newrelic*`, `telemetry`.
- Any changes to `upgrade_action_runs` DB schema, `configs.manage` ACL feature, or `/api/upgrade_actions/actions` canonical endpoint.

## Implementation Plan

### Phase 1: Remove legacy bridges and decouple `@open-mercato/upgrade-actions`
- 1.1 Clean up `packages/core/src/modules/configs` legacy upgrade-actions bridges (`api/openapi.ts`, `api/upgrade-actions/`, `lib/upgrade-actions-contract.ts`, `services/upgradeActionsService.ts`, `lib/upgrade-actions.ts`).
- 1.2 Remove `AppShell.canManageUpgradeActions` prop/wiring and `packages/ui/src/backend/upgrades/UpgradeActionBanner.tsx`.
- 1.3 Decouple `packages/upgrade-actions` from legacy bridges and remove `packages/shared/src/modules/upgrade-actions-compatibility.ts`.

### Phase 2: Update tests, docs, deprecation allowlist, and upgrade notes
- 2.1 Update unit tests, integration tests, and docs referencing the removed bridges.
- 2.2 Prune stale allowlist entries via `node scripts/check-deprecations.mts --prune` and verify `node scripts/check-deprecations.mts`.
- 2.3 Add `upgrade-notes/unreleased/2026-12-23-remove-legacy-upgrade-actions-bridges.md`.

### Phase 3: Validation gate
- 3.1 Run generators, builds, deprecation checks, i18n checks, typecheck, and unit tests.

## Risks

- Downstream apps still importing `@open-mercato/core/modules/configs/api/openapi` upgrade schemas, `@open-mercato/ui/backend/upgrades/UpgradeActionBanner`, `AppShell.canManageUpgradeActions`, or calling `/api/configs/upgrade-actions` must migrate to `@open-mercato/upgrade-actions` (deprecated in `v0.11.0`, documented in `0.10.0-to-0.11.0.md` and the new `upgrade-notes/unreleased/` fragment).
- `compareVersions` and type re-exports in `configs/lib/upgrade-actions.ts` were not tagged `@deprecated` in `v0.11.0`; retaining them with `earliest-removal=0.13.0` avoids an unannounced breaking change while decoupling `@open-mercato/upgrade-actions`.

## Progress

PR: #14130

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Remove legacy bridges and decouple `@open-mercato/upgrade-actions`

- [x] 1.1 Remove deprecated configs upgrade-actions bridges — d71e8fbf0ec
- [x] 1.2 Remove deprecated UI AppShell prop and UpgradeActionBanner shim — 413ad4e1be5
- [x] 1.3 Decouple upgrade-actions package and remove compatibility bridge — 31418c51512

### Phase 2: Update tests, docs, deprecation allowlist, and upgrade notes

- [x] 2.1 Update unit tests, integration tests, and docs — 4ee14605212
- [x] 2.2 Prune deprecation allowlist and verify deprecation check — fc63c18a286
- [x] 2.3 Add removal upgrade-note fragment — 67b3cc0cbde

### Phase 3: Validation gate

- [x] 3.1 Run validation gate and verify checks pass — 4862121a1a2
