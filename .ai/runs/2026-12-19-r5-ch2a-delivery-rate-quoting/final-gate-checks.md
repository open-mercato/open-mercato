# Final gate — Steps 1.1–2.4

**When:** 2026-12-19T19:40:24Z
**Commits:** f9e717a67b..4bb70d69c4 (Steps 2.1–2.4 checkpoint rolled into this gate)
**Runner:** local mode (no compose `app` container), Node 24.16.0; turbo tasks with `--force` (shared turbo cache)

## validation.commands

| Command | Result |
|---|---|
| `yarn build:packages --force` | pass |
| `yarn generate` | pass |
| `yarn build:packages --force` | pass |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-values --baseline` | pass |
| `yarn i18n:check-usage` | pass (advisory unused-key list; none of this card's keys) |
| `yarn typecheck --force` | pass |
| `yarn test --force --continue` | 128/130 packages pass. Failures are pre-existing and unrelated: `create-mercato-app` 86 agentic-harness tests (`bwrap: setting up uid map: Permission denied`, sandbox of this machine); `@open-mercato/app` `api-dispatcher.integration.test.ts` (the generated-shards mock is not applied, the real route manifest is registered; this branch changes nothing under `apps/mercato`, the dispatcher or the registry). A first run under the Polish locale also failed two `cli` `mercato.test.ts` cases on translated CLI copy; under `LANG=en_US.UTF-8` cli passes 3937/3937. |
| `yarn build:app --force` | pass with `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384` (first run: heap OOM at the default limit) |

Package counts: checkout 1153 passed (37 real-Postgres skipped), ecommerce 991, cart 1011, core 43397 (wms, module-decoupling, moved-ecommerce-modules-compat, privacy-table-coverage), cli 3937 (module-facts.bc-guard, no cap raised).

## Card gate

| Check | Result |
|---|---|
| `yarn check:classic-di-injection` (after build) | pass — 314 DI keys, no unresolvable parameter |
| `yarn check:module-coupling --fail` | pass — 0 new blocking pairs |
| `yarn money:check-new-code` | pass |
| `yarn check:dep-versions` | pass |
| `node scripts/check-upgrade-notes-fragments.mjs` | pass |
| `yarn db:generate` | no changes for checkout, ecommerce, cart; `wms`, `communication_channels`, `forms`, `query_index` emit pre-existing drift (wms: `idempotency_key` columns and an FK rename; this branch changes no wms entity or snapshot). Output discarded. |
| Playwright TC-CHKT-057 | not run locally; CI is its first run |
| Real-Postgres suite | not needed (no lock or CAS path) |
| UI / design-system pass | skipped — no UI in this card |
