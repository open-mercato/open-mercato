# Tolerate duplicate command registration in CLI/worker processes

Refs #8634 (step 0 of 2; the shared-chunk build that removes the duplication itself ships separately).

## Goal

Stop CLI, worker and scheduler processes from crashing with `Duplicate command registration for id …` when an app module's `di.ts`, `cli.ts` or `setup.ts` imports a file from its `commands/` folder.

## Context

`dynamicLoader` compiles each generated registry into its own esbuild bundle with app sources inlined, so a command file reached from `di.generated` (or `modules.cli.generated`) is evaluated again when `command-loaders.generated` loads it. Its top-level `registerCommand` runs twice. Outside `NODE_ENV=development` the registry throws:

- at startup, when two eagerly loaded bundles (e.g. `di.generated` and `modules.cli.generated`) both inline the file — `loadBootstrapData` rejects and the process exits;
- lazily, on the first resolution of another command from the same module — `load()` runs every fallback loader of the module; the call throws once and succeeds on retry (esbuild's `__esm` init does not run twice), so the failure is intermittent.

Command id uniqueness across files is already enforced at generation time (`renderCommandLoadersFile`, `packages/cli/src/lib/generators/module-registry.ts`), so the runtime throw only guards against re-evaluation of the same file.

## Scope

- `packages/shared/src/lib/commands/registry.ts` — outside development, a duplicate `register()` / `registerLoaders()` keeps the first entry and warns once per id/key instead of throwing. Development behaviour (last wins, HMR debug log) is unchanged.
- `packages/cli/src/lib/generators/module-registry.ts` — `yarn generate` warns when an app module's `di.ts`, `cli.ts` or `setup.ts` statically imports from `./commands/`.
- Tests: registry unit tests; a regression test that compiles a fixture app with the real `compileAppSourceFile` and reproduces both the startup and the lazy path; generator warning test.
- Documentation note on the hazard. `packages/shared/AGENTS.md` is over the agent instruction budget (`yarn agents:check-budget` allows it only to shrink), so step 4.1 landed in `.ai/docs/module-development.md` → Module Rules instead.

## Non-goals

- Changing how `dynamicLoader` bundles generated registries (step 2 of #8634).
- Sharing module-level state (`AsyncLocalStorage`, `instanceof`) across bundles — still duplicated after this change.
- Package modules: `@open-mercato/*` imports stay external and are evaluated once, so the generator warning is limited to app modules.

## Implementation Plan

### Phase 1: Registry tolerance

- 1.1 Keep the first handler/loader on duplicate registration outside development and warn once per id.
- 1.2 Update registry unit tests (duplicate no longer throws, first wins, single warning).

### Phase 2: Regression through the real bundler

- 2.1 Add a `dynamicLoader` test that compiles a fixture app with `compileAppSourceFile` and covers the startup and lazy duplicate paths.

### Phase 3: Generator warning

- 3.1 Warn when an app module's `di.ts`, `cli.ts` or `setup.ts` imports from `./commands/`.
- 3.2 Cover the warning (fires / does not fire) in `silent-convention-warnings.test.ts`.

### Phase 4: Documentation

- 4.1 Note the hazard in `packages/shared/AGENTS.md`.

## Risks

- A genuine id clash that bypasses the generator (a command registered by hand outside `commands/`) now keeps the first handler with a warning instead of failing fast. Mitigated by the generator check and the explicit warning.

## Progress

PR: #12612

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Registry tolerance

- [x] 1.1 Keep the first handler/loader on duplicate registration outside development and warn once per id — c21c72c04fc
- [x] 1.2 Update registry unit tests — c21c72c04fc

### Phase 2: Regression through the real bundler

- [x] 2.1 Add dynamicLoader regression test for startup and lazy duplicate paths — c7873efbbad

### Phase 3: Generator warning

- [x] 3.1 Warn when an app module's di.ts, cli.ts or setup.ts imports from ./commands/ — f925029ff1e
- [x] 3.2 Cover the generator warning in silent-convention-warnings tests — f925029ff1e

### Phase 4: Documentation

- [x] 4.1 Note the hazard in packages/shared/AGENTS.md — 446bd88a8db

Review fixes (om-auto-review-pr): 11c7fb93ae5 — loader duplicates get their own warning; aliased `@/modules/<id>/commands/...` imports are detected.
