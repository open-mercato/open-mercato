# Optional upgrade actions runtime

## TLDR

Make `@open-mercato/upgrade-actions` the opt-in owner of upgrade action discovery, execution, operator tooling and the backoffice banner. Apps can run with the optional package omitted. The default app preserves the deprecated Configs route through the compatibility window.

## Overview and problem

[#11257](https://github.com/open-mercato/open-mercato/pull/11257) extracted the banner. [#10475](https://github.com/open-mercato/open-mercato/pull/10475) introduces module-owned action manifests and a shared execution ledger. Putting the execution feature in the same optional package as the banner lets deployments omit the entire upgrade-action runtime.

## Architecture and implementation plan

1. Move the action catalog, scoped runner, CLI and HTTP handlers to the optional package. Keep the declarative action type in Shared and each action handler in its owning module. Use the existing generated server registries to supply the catalog only when the optional module is enabled.
2. Register the canonical routes and CLI in the optional module. Preserve `configs.manage`, explicit tenant and organization selection, module gates and both feature flags. Use a neutral compatibility registration for the deprecated Configs URL and legacy catalog imports during their bridge window. The Configs package has no package dependency on the optional runtime.
3. Preserve stored completion keys and the historical database migration. Disabling and re-enabling the feature keeps the same records, schema, and lock namespace.
4. Update operator and module author documentation. Verify generation, boot and the Configs compatibility route with the feature absent, then verify the canonical and compatibility URLs, banner, CLI and shared ledger with the module enabled.

## Data models

`upgrade_action_runs` keeps its table, indexes, completion keys and rows. Each action keeps its ID and version. Data and ledger changes remain atomic. The migration history is retained for deployments that have already applied the original migration.

## API contracts

- `GET /api/upgrade_actions/actions` lists the first eligible pending action for the selected organization. `POST` accepts the existing action ID payload and localized response format. The routes exist only for opted-in deployments.
- The deprecated `/api/configs/upgrade-actions` endpoint delegates to the same handlers when the optional feature is enabled. Without it, the established disabled responses remain an empty list for GET and HTTP 403 for POST.
- Both entry points require `configs.manage`. The CLI uses the same runtime, requires explicit tenant and organization, and keeps the existing tenant-wide opt-in and undo rules.

## Migration & Backward Compatibility

Existing banner and API users enable `upgrade_actions` alongside Configs and Directory and regenerate. The documented flags still control the feature. Existing authorized callers of the Configs URL can keep using it when the module is enabled. The new CLI is `mercato upgrade_actions actions list|up|down`. The older command name only appeared on the unmerged branch. Deployment requires no data rewrite or ledger reset.

## Verification

- Default app boots with the optional module omitted. Representative Configs operations work. The deprecated route responds as disabled and the canonical route and CLI are absent, even with the server flag on.
- With the module enabled, both routes read the same next action and the same persisted status. Verify RBAC, scope, repeat apply, legacy completion records, scheduler rollback, and CLI apply, undo and tenant-wide opt-in.
- Verify the browser banner, translated success, refresh and persistence against a live opted-in build. Unit tests cover generator variants, compatibility dispatch and the existing runner semantics.

## Risks & impact

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Default app initializes optional code | High | Gate action manifest generation on registration. Keep the legacy route independent of the optional package. |
| Existing actions rerun | High | Preserve migration history, ledger schema, identity, scoped lock and completion rows. |
| Deprecated and new URLs diverge | Medium | Route both through one implementation and exercise both with a single fixture organization. |

## Final compliance report

Validation results are recorded with the implementation.

## Changelog

- 2026-11-30 — Planned extraction of execution, API and operator tooling into the optional package.
