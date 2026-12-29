---
pr: 14130
spec: .ai/specs/2026-11-30-optional-upgrade-actions-runtime.md
---

## Legacy `configs` and `ui` upgrade-actions bridges removed (#14130)

No database migration.

The compatibility bridges deprecated in `0.11.0` when upgrade actions moved to `@open-mercato/upgrade-actions` have been removed:

- **API route:** `GET` and `POST /api/configs/upgrade-actions` (`packages/core/src/modules/configs/api/upgrade-actions/route.ts`) are removed. Call `/api/upgrade_actions/actions` instead (requires `@open-mercato/upgrade-actions` enabled in `src/modules.ts` and `configs.manage`).
- **Configs OpenAPI and contract exports:** `upgradeActionSchema`, `upgradeActionsListResponseSchema`, `executeUpgradeActionRequestSchema`, and `executeUpgradeActionResponseSchema` are removed from `@open-mercato/core/modules/configs/api/openapi`, and `@open-mercato/core/modules/configs/lib/upgrade-actions-contract` is removed. Import them from `@open-mercato/upgrade-actions/modules/upgrade_actions/api/contract` (or `@open-mercato/shared/modules/upgrade-actions-http`).
- **Configs service and catalog exports:** `@open-mercato/core/modules/configs/services/upgradeActionsService` (`isUpgradeActionsEnabled`, `getCurrentVersion`, `listPendingUpgradeActions`, `executeUpgradeAction`) and the deprecated `upgradeActions`, `actionsUpToVersion`, and `findUpgradeAction` exports from `@open-mercato/core/modules/configs/lib/upgrade-actions` are removed. Declare actions in each module's `upgrades.ts` manifest and import runtime helpers from `@open-mercato/upgrade-actions`.
- **UI shell and banner shim:** `AppShellProps.canManageUpgradeActions`, `@open-mercato/ui/backend/upgrades/UpgradeActionBanner`, and the internal `backend:upgrade-actions:legacy-banner` injection spot are removed. Enable `@open-mercato/upgrade-actions` in `src/modules.ts` so the banner injects automatically via `backend:layout:top`. To disable upgrade actions completely (banner, API, and CLI), remove `@open-mercato/upgrade-actions` from `src/modules.ts`. To hide the banner while keeping the `upgrade_actions` API and CLI active (replacing `canManageUpgradeActions={false}`), disable the injection widget in `src/modules.ts` on an ungated (or `NEXT_PUBLIC_`-gated) module entry so both server and client bootstrap apply it:

  ```ts
  {
    id: 'upgrade_actions',
    from: '@open-mercato/upgrade-actions',
    overrides: {
      widgets: {
        injection: {
          'upgrade_actions.injection.banner': null,
        },
      },
    },
  }
  ```
- **Deprecated for `0.13.0`:** `compareVersions` and the type re-exports (`UpgradeActionContext`, `UpgradeActionDefinition`, `UpgradeActionScope`) remain in `@open-mercato/core/modules/configs/lib/upgrade-actions` with `earliest-removal=0.13.0`. Import types from `@open-mercato/shared/modules/upgrade-actions` and `compareVersions` from `@open-mercato/upgrade-actions/modules/upgrade_actions/lib/upgrade-actions`.
