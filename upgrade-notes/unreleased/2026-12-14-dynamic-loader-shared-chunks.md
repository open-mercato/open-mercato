---
pr: 12616
---

## CLI, worker and scheduler load app modules once per process (#12616)

No database migration.

- `loadBootstrapData` / `bootstrapFromAppRoot` now compile the generated registries, `src/modules.ts` and `src/di.ts` in one esbuild build with code splitting. Code shared by several registries is emitted once under `.mercato/generated/chunks/`, so an app module imported from, for example, `di.ts`, `cli.ts` and a command is evaluated once per process (#8634). Module-level state (`AsyncLocalStorage`, registries, classes used with `instanceof`) is no longer split between registries in CLI, worker and scheduler processes.
- Behavior change: module-scope code in app modules reachable from several registries runs once instead of once per registry. Code that read a registry (entity ids, modules, DI) at module scope and relied on a later registry re-evaluating it must read the registry inside a function instead.
- The compile cache format moves to version 6; existing `.mercato/generated/*.mjs` caches are rebuilt once on the first start after the upgrade.
- Lazily imported code (subscribers, workers, commands) now lives in its own chunk file, loaded on first use. Each bootstrap marks the chunks of the build it loaded as in use; a rebuild prunes only chunks the current build does not reference and that no process has loaded for 7 days. A worker that runs longer than that without a restart, while another process rebuilds the app after a code change, can still miss a lazy chunk: restart long-lived workers after changing app code, as you would to pick up the change anyway.
- If the shared build fails, the loader logs a warning and compiles each registry separately, as before. Set `OM_DYNAMIC_LOADER_SHARED_CHUNKS=false` to force that legacy mode while you investigate a problem; remove it afterwards, because it brings the duplicated module state back.
