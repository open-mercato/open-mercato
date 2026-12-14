---
pr: 12616
---

## CLI, worker and scheduler load app modules once per process (#12616)

No database migration.

- `loadBootstrapData` / `bootstrapFromAppRoot` now compile the generated registries, `src/modules.ts` and `src/di.ts` in one esbuild build with code splitting. Code shared by several registries is emitted once under `.mercato/generated/chunks/`, so an app module imported from, for example, `di.ts`, `cli.ts` and a command is evaluated once per process (#8634). Module-level state (`AsyncLocalStorage`, registries, classes used with `instanceof`) is no longer split between registries in CLI, worker and scheduler processes.
- Behavior change: module-scope code in app modules reachable from several registries runs once instead of once per registry. Code that read a registry (entity ids, modules, DI) at module scope and relied on a later registry re-evaluating it must read the registry inside a function instead.
- The compile cache format moves to version 6; existing `.mercato/generated/*.mjs` caches are rebuilt once on the first start after the upgrade. Unused chunks older than 10 minutes are pruned on the next rebuild.
- If the shared build fails, the loader logs a warning and compiles each registry separately, as before. Set `OM_DYNAMIC_LOADER_SHARED_CHUNKS=false` to force that legacy mode while you investigate a problem; remove it afterwards, because it brings the duplicated module state back.
