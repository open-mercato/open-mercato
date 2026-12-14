# Load each app module once per CLI/worker process (shared-chunk bootstrap build)

Refs #8634 — step 2 of 2 (step 1, the registry crash guard, is #12612).
Mode: Spec-implementation run (phased brief). No spec: internal build mechanism, approved by the user without a spec.

## Tasks

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Add failing regression test for duplicated app module state across bootstrap entries | inline | done | ce6123af217 |
| 1 | 1.2 | Build the bootstrap entry set in one esbuild build with shared chunks | inline | done | (this commit, with 1.3) |
| 1 | 1.3 | Route bootstrap loaders through the shared entry set | inline | done | (this commit, with 1.2) |
| 2 | 2.1 | Fall back to isolated per-entry builds when the shared build fails | inline | done | (this commit) |
| 2 | 2.2 | Cover optional entries, cache reuse, invalidation and stale chunk pruning | inline | done | (this commit) |
| 2 | 2.3 | Add OM_DYNAMIC_LOADER_SHARED_CHUNKS kill switch | inline | done | (this commit) |
| 3 | 3.1 | Document the change (upgrade note, module-development note) | inline | done | (this commit) |

## Goal

In CLI, worker and scheduler processes every app module is evaluated once, so module-level state (`AsyncLocalStorage`, `Map` registries, singletons, entity classes used with `instanceof`) is shared across the generated registries, the app DI module and the app modules file — as it already is in Next.js and Jest.

## Context

`loadBootstrapDataWithActiveEsbuild`, `loadAppModuleOverrides`, `loadAppDiRegistrar` and the `bootstrap-registrations` loader (`packages/shared/src/lib/bootstrap/dynamicLoader.ts`) each call `compileAndImport`, which runs a separate `esbuild.build({ bundle: true })` per entry. Package imports stay external (one copy), but app sources are inlined into every bundle that reaches them, so each bundle carries its own copy.

## Design

- **Entry set.** One fixed set, independent of the caller, so every consumer shares the same chunk graph: `.mercato/generated/{entities.ids, modules.cli, di, search, command-loaders, web-research-adapters, command-interceptors, workflows, events, crud-form-section-facts, entities, bootstrap-registrations}.generated.ts`, `src/modules.ts` (→ `app-modules-overrides.compiled.mjs`) and `src/di.ts` (→ `app-di.compiled.mjs`). Absent files are left out of the build.
- **One build.** `esbuild.build({ entryPoints: [{ in, out }], outdir: generatedDir, bundle: true, splitting: true, format: 'esm', outExtension: { '.js': '.mjs' }, chunkNames: 'chunks/[name]-[hash]', metafile: true })` with the existing plugins/tsconfig. Entry outputs keep today's paths (`<name>.generated.mjs`, `app-di.compiled.mjs`, `app-modules-overrides.compiled.mjs`), so callers, `generatedCacheRecovery` (walks `.mjs` recursively) and the `?cache=<hash>` import URL are unchanged. Chunks are content-hashed, so they never need URL cache-busting and every entry imports the same chunk URL → evaluated once per process.
- **Cache.** Per-entry `.cache.json` keeps its shape; `dependencies` also lists the entry's imported chunk files, so a missing/changed chunk invalidates it. `DYNAMIC_LOADER_CACHE_VERSION` 5 → 6 forces one shared rebuild after upgrade. If every present entry's cache is valid, nothing is built; otherwise the whole set is rebuilt together. The prepare step is memoized per app root for the lifetime of one esbuild lifecycle scope.
- **Degradation.** If the shared build fails (one broken file breaks a multi-entry build), log a warning and let each entry compile on its own as today (failure isolation per optional registry is preserved). Those per-entry caches carry `isolated: true`, so the next start retries the shared build. Import-time failures keep today's handling (mandatory → throw, optional → error log + fallback).
- **Stale chunks.** After a successful build, delete `chunks/*.mjs` not produced by it and older than 10 minutes (another process may still be importing a previous build).
- **Kill switch.** `OM_DYNAMIC_LOADER_SHARED_CHUNKS=false` restores per-entry builds.

## Scope

- `packages/shared/src/lib/bootstrap/dynamicLoader.ts` and its `__tests__`.
- Existing tests that seed version-5 caches move to version 6.
- `upgrade-notes/unreleased/` fragment and `.ai/docs/module-development.md`.

## Non-goals

- Other separately compiled app sources: provider manifests (`cache-providers`, `kms-drivers`, `ocr-providers`, …), `packages/cli` queue/scheduler/event-transport manifests, and the ai-assistant generated-registry loader. They stay per-file; listed as follow-up.
- The Next.js runtime and Jest (already one module graph).
- The command registry guard (#12612).

## Risks

- Module-scope code reachable from `src/modules.ts` is now evaluated once, before `registerEntityIds` — previously the later copies ran after it. Verify with M2/S3; if it matters, register entity ids before loading overrides.
- One rebuild of the whole set on any change instead of one file (bounded: same total input).
- Concurrent cold starts (worker + scheduler) both building: same as today (identical outputs); chunk pruning is age-gated.

## Verification (checkpoints)

Test catalogue: `plan-8634-testy.md` (cockpit artifact). U1–U9 as unit/subprocess tests in this PR; M1–M3 on the monorepo app; S1–S5 on a standalone app scaffolded via an isolated Verdaccio (`MERCATO_STACK=om8634`, `VERDACCIO_PORT=4874`, `VERDACCIO_URL=http://localhost:4874`), each run before (main) and after the fix where it applies. Not possible: N1 reporter's exact app, N2 Windows, N3 production load, N4 unknown third-party apps.
