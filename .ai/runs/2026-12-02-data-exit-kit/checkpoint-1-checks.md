# Checkpoint 1 — Steps 1.1..2.5

**When:** 2026-12-02T11:07:05Z
**Commits:** 534afb1da1..46d59a5355
**Touched areas:** packages/shared (data-exit contract, Module.dataExit), packages/cli (generator), packages/core (decoupling test), packages/enterprise data_exit (scaffold, entities + migration, access, scope, inventory, denylist, table-json exporter), apps/mercato + create-app template (module flag, env example).

| Check | Result |
|---|---|
| `tsc --noEmit` packages/shared | ✅ pass |
| `tsc --noEmit` packages/cli | ✅ pass |
| `tsc --noEmit` packages/enterprise | ✅ pass |
| jest packages/shared src/modules | ✅ 295 passed |
| jest packages/cli src/lib | ✅ 3058 passed; 2 failures in generate-child-process / generate-quiet-entrypoint reproduce on the base without this change (environment) |
| jest packages/core module-decoupling | ✅ 20 passed |
| jest packages/enterprise data_exit (incl. real PostgreSQL exporter test via DATA_EXIT_TEST_DATABASE_URL) | ✅ 38 passed |
| `yarn build:packages` | ✅ pass |
| `yarn generate` (data_exit enabled) | ✅ pass |
| `yarn db:generate` | ✅ data_exit migration only (unrelated forms/wms drift discarded) |
| `yarn i18n:check-sync` / `i18n:check-usage` | ✅ in sync / advisory only |
| `yarn template:sync` | ✅ pass |
| UI verification | ⏭️ skipped — no UI touched in this window |
