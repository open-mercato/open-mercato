# Checkpoint 3 — Monorepo Wiring, Package Boundaries & Code Generation

- **Date:** 2026-12-15
- **Completed steps:** 18 / 20 (Phases 1–7 complete)
- **Runner:** Local mode (no compose `app` container running)

## Checks Run

| Check | Outcome | Evidence |
|---|---|---|
| `yarn install` | PASS | Linked `@open-mercato/calendar-sync`, `@open-mercato/google-auth`, `@open-mercato/enterprise-channel-google-calendar` workspace packages |
| `yarn template:sync` | PASS | Shared app/template files and package dependencies in sync (`calendar_sync` and `channel_google_calendar` tracked in `TEMPLATE_COMMENTED_MODULES`) |
| `OM_ENABLE_ENTERPRISE_MODULES=true yarn generate` | PASS | 828 OpenAPI paths, 599 requestBody schemas, 492 generated artifacts refreshed |
| `yarn tsx --tsconfig apps/mercato/tsconfig.json packages/enterprise/scripts/generate-rls-table-inventory.mjs` | PASS | 454 explicit tables (+7 `calendar_sync_*` tables classified in `tableInventory.generated.ts`) |
| `yarn packages:check-peer-deps` | PASS | `Peer dependencies OK (7 allowlisted)` |
| `@open-mercato/google-auth` Jest | PASS | 6/6 tests passed |
| `@open-mercato/channel-gmail` Jest | PASS | 14 suites, 183/183 tests passed |
| `@open-mercato/calendar-sync` Jest | PASS | 9 suites, 66/66 tests passed |
| `@open-mercato/enterprise-channel-google-calendar` Jest | PASS | 16/16 tests passed (including conformance suite + Enterprise fail-closed gate) |

## Package Boundary Verification

- `@open-mercato/calendar-sync` (`packages/calendar-sync`): MIT OSS standalone workspace package, registered in `apps/mercato/src/modules.ts` as `{ id: 'calendar_sync', from: '@open-mercato/calendar-sync' }`.
- `@open-mercato/google-auth` (`packages/google-auth`): MIT OSS standalone workspace library, consumed by both `@open-mercato/channel-gmail` (with BC re-exports) and `@open-mercato/enterprise-channel-google-calendar`.
- `@open-mercato/enterprise-channel-google-calendar` (`packages/enterprise-channel-google-calendar`): Commercial Enterprise standalone workspace package (`private: true`, commercial `LICENSE.md`, `publishConfig.access: restricted`, gated behind `OM_ENABLE_ENTERPRISE_MODULES=true`), linked in `packages/enterprise/LICENSE.md`, `packages/enterprise/README.md`, and `apps/docs/docs/enterprise/overview.mdx`.
