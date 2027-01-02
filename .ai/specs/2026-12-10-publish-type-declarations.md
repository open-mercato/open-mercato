# Publish Type Declarations

## TLDR

Every `@open-mercato/*` package points the `types` condition of its `exports` (and core's
`#generated/*` `imports`) at TypeScript sources, and no package ships declarations. `skipLibCheck`
skips only `.d.ts` files, so a standalone app's `tsc --noEmit` and the type-check step of
`next build` check every reachable framework source file as app code (#7701). This spec makes the
shared package build emit `.d.ts` files into `dist/` next to the JavaScript, points the published
`types` at them, and keeps the monorepo reading sources through a custom export condition,
`@open-mercato/source`, set in `tsconfig.base.json`. Import paths and runtime files do not change.

## Overview

| Who | Resolves `@open-mercato/*` types from | How |
|-----|----------------------------------------|-----|
| Packages and apps in this repo | `src/**/*.ts(x)` (unchanged) | `customConditions: ["@open-mercato/source"]` in `tsconfig.base.json`; the condition comes first in every entry |
| Published consumers (standalone apps) | `dist/**/*.d.ts` (new) | They do not set the condition, so TypeScript takes `types` |
| Runtime (Node, esbuild, Next.js bundler) | `dist/**/*.js` (unchanged) | Unknown conditions are ignored; `default` wins |
| Jest in this repo | `src` (unchanged) | `moduleNameMapper`; the provider resolver asks for `@open-mercato/source` |

## Problem Statement

- A standalone app type-checks the framework's sources on every run. In one production app the
  framework accounted for most of the program: checked against packed packages from `main`,
  18,416 files and 2.17M lines of TypeScript, 134 s and 10.4 GB of heap with TypeScript 6
  (see Changelog for the measured comparison). The default `typecheck` script of the standalone
  template caps the heap at 8 GB.
- Type errors inside framework sources surface as app errors: optional dependencies the app does
  not install (`hucre/xlsx`, `@node-rs/argon2`), a generated entity id the app's registry lacks,
  or a third-party type version that differs from the one the framework was built against.
- Apps work around it today with their own declaration emit and tsconfig `paths`, which breaks on
  every upgrade.

## Proposed Solution

1. **Emit declarations in the shared build.** `buildPackage` (`scripts/build-package.mjs`) gains a
   `declarations` option (default `true`, never in watch mode). After esbuild it calls
   `emitDeclarations` (`scripts/lib/emit-declarations.mjs`): one
   `tsc --emitDeclarationOnly --noCheck` run per package that extends the package's own
   `tsconfig.json`, stages output in a temp directory and writes each `.d.ts` atomically next to
   the `.js` under the root's `outDir`. It copies authored `.d.ts` files, copies JSON files that an
   emitted declaration imports when the runtime build did not place them, and prunes declarations
   whose source was removed. A declaration diagnostic fails the build. `{ roots: [{ dir, outDir }] }`
   emits several source roots in one run; `false` skips the step for a second build of the same
   package.
2. **Point `types` at `dist`.** In every `exports`/`imports` condition object, `types` becomes one
   `./dist/**/*.d.ts` path (the `.ts`/`.tsx` fallback arrays collapse because both compile to
   `.d.ts`). Top-level `types` fields that named `./src/index.ts` point at `./dist/index.d.ts`.
3. **Keep the monorepo on sources.** The previous `types` value moves to a new first condition:

   ```json
   "./modules/customers": {
     "@open-mercato/source": "./src/modules/customers/index.ts",
     "types": "./dist/modules/customers/index.d.ts",
     "default": "./dist/modules/customers/index.js"
   }
   ```

   `tsconfig.base.json` sets `"customConditions": ["@open-mercato/source"]`; every package and
   `apps/mercato` extend it, so type-checking, editors and the Next.js TypeScript step keep reading
   sources without a build.
4. **Fix what cannot be written to a declaration.** `GET` in
   `inbox-ops/src/modules/inbox_ops/api/proposals/route.ts` declares `Promise<NextResponse>` (TS4058:
   the inferred type named MikroORM's `OptionalProps`), and `emptyStateIllustrations` in
   `ui/src/primitives/empty-state-illustration.tsx` is annotated as a readonly array of its two
   artwork entry types (TS7056: the inferred tuple is too long to serialize). The payment_gateways
   `i18n/{en,pl}.ts` re-exports of JSON need no source change: the JSON copy covers them.

## Architecture

- Core emits `src` and `generated` in one run (sources import `#generated/*`), into `dist/` and
  `dist/generated/`; its second `buildPackage` call for `generated` passes `declarations: false`.
  Documents emits `src` and `server` (the `./collab-server` export). `storage-s3`, which runs its
  own esbuild script, calls `emitDeclarations` directly. `cache-provider-ignite` drops its own
  `tsc` step and `tsconfig.build.json`.
- The emit config overrides `include`, so a package whose `tsconfig.json` has no inputs of its own
  (`ai-assistant` extends the root config, which excludes `packages`) still emits.
- Sibling packages resolve as external libraries through `@open-mercato/source`, so each package
  emits only its own files.
- `scripts/jest-typescript-resolver.cjs` reaches default provider sources before a build through
  `@open-mercato/source` instead of `types`.
- `packages/create-app/scripts/design-system-sources.mjs` resolves a public import to the source
  file it exports through `@open-mercato/source` (falling back to `types`), so the checked
  design-system and example surface inventories keep naming source files under `node_modules`
  rather than declarations.
- `turbo.json` adds `scripts/lib/emit-declarations.mjs` to `globalDependencies`, and typecheck inputs
  drop `dist/**/*.d.ts`, which the monorepo no longer reads.
- The CLI module scanners (`scanner.ts`, `openapi.ts`, `module-extension-facts.ts`, `agent-files.ts`)
  ignore `.d.ts` files, because they scan `dist` in standalone apps.
- Enterprise packages (`packages/enterprise` and `packages/enterprise-*`) keep their manifests and
  sources. Only the core team changes them (CONTRIBUTING.md § Enterprise Module Contributions), so
  `buildPackage` emits no declarations for them by default and the metadata guard skips them. Moving
  them to the same shape is a separate follow-up.

## Data Models

None. No entities, migrations or persisted values change.

## API Contracts

No HTTP routes, events, DI keys, ACL features or CLI commands change. The contract surface is the
package manifests (`BACKWARD_COMPATIBILITY.md` § 4 Import Paths):

| Field | Before | After |
|-------|--------|-------|
| `exports[subpath]` / `imports[subpath]` keys | unchanged | unchanged |
| `default` | `./dist/**/*.js` | unchanged |
| `types` | `./src/**/*.ts` or `[".ts", ".tsx"]` | `./dist/**/*.d.ts` |
| `@open-mercato/source` | — | the previous `types` value, first key |
| top-level `types` | `./src/index.ts` (14 packages) | `./dist/index.d.ts` |
| `files` | `dist`, `src` | unchanged; `dist` now contains `.d.ts` |

## Alternatives Considered

| Option | Why not |
|--------|---------|
| tsconfig `paths` in the monorepo instead of a condition | Needs a mapping for every wildcard export of every package and drifts from the manifests |
| Build declarations before type-checking the monorepo | Adds a build to every typecheck and editor session; stale declarations mislead |
| Rewrite `exports` at publish time (`publishConfig` overrides) | Duplicates every exports map and depends on the publishing tool honouring the override |
| Only document `skipLibCheck` | It does not skip `.ts` sources |

## Implementation Approach

Single phase, shipped in one PR:

1. Annotate the two exports that block declaration emit.
2. Add `emitDeclarations`, wire it into `buildPackage`, core, documents, storage-s3 and
   cache-provider-ignite.
3. Rewrite the manifests, add `customConditions`, switch the jest resolver and the create-app
   inventory generator to the new condition, and update the tests that pinned the old manifest shape
   (shared export-map tests, the ai-assistant packed-export test, the core and ledger
   moved-module tests).
4. Guard: `scripts/__tests__/publish-package-metadata.test.mjs` fails when a `types` entry is not one
   `./dist/**/*.d.ts` path, when `@open-mercato/source` is not the first condition, or when `types`
   and `default` disagree. The build fails on any declaration diagnostic.

## Migration & Backward Compatibility

Additive for consumers. Every import path that resolved before resolves to the same runtime file;
TypeScript now reads its declaration instead of its source. `src` stays in the published packages.

| Surface | Category | Change |
|---------|----------|--------|
| Package `exports`/`imports` subpaths | 4 — Import Paths | Same keys, same runtime targets; new first condition; `types` targets `.d.ts` |
| `emptyStateIllustrations` (`@open-mercato/ui/primitives/empty-state-illustration`) | 2 — Types | Readonly array of its entry union instead of a fixed tuple; `EmptyStateIllustrationKind` is the same union |
| `GET` (inbox_ops proposals route) | 3 — Signatures | Return type written out as `Promise<NextResponse>`; same runtime |
| `buildPackage` options | internal build script | New optional `declarations` option |

- Consumers using `moduleResolution: "node"`/`"node10"` read the top-level `types`, which now
  points at the same declaration.
- The single-string exports of core and shared (`".": "./dist/index.js"`) gain types once
  `dist/index.d.ts` exists.
- Consumers must not set `@open-mercato/source`: it maps to `.ts` sources that rely on the
  monorepo's generated files and dependencies.
- An `upgrade-notes/unreleased/` fragment records the change; no action is required. Nothing is deprecated.

## Integration Coverage

No API route or UI path changes, so no Playwright spec is added. Coverage is at the build and
package level:

| Path | Check |
|------|-------|
| Declaration emit, JSON copy, authored `.d.ts`, pruning, several roots, failure on a diagnostic | `scripts/__tests__/build-package.test.mjs` |
| Manifest shape for every package | `scripts/__tests__/publish-package-metadata.test.mjs` |
| A packed package resolves its root types to `dist/index.d.ts` under `bundler` and `NodeNext` | `packages/ai-assistant/src/__tests__/package-exports.test.ts` |
| Explicit shared subpaths map source, declaration and runtime files that all exist | `packages/shared/src/lib/{auth,db}/__tests__/*Export.test.ts` |
| Create-app inventories still name source files | `packages/create-app/src/lib/design-system-inventory.test.ts` |
| Monorepo still type-checks from sources | `yarn typecheck` |
| Next.js bundles `dist/*.js`, not the `@open-mercato/source` targets | `yarn build:app` |
| Packed standalone app installs and boots | `yarn test:create-app:kernel` (CI job "Boot packed standalone kernel") |

## Risks & Impact Review

| Risk | Severity | Affected area | Mitigation | Residual |
|------|----------|---------------|------------|----------|
| A new export has a type tsc cannot write (TS4058, TS7056) | Medium | Package build | The build fails with the diagnostic, so CI stops it before release | Contributors add an annotation |
| A declaration collapses to `any`, silently weakening consumer checks | Medium | Consumers | `--noCheck` still infers declared types; a probe of deliberate misuses still errors against the packed `.d.ts` | Covered by the probe, not by CI |
| A bundler honours unknown conditions and loads `.ts` sources | Low | Runtime | Node, esbuild and Next.js ignore unknown conditions; `yarn build:app` output references only `dist` | None found |
| Build time, memory and package size grow | Low | CI, release, consumers | One `tsc --noCheck` per package; core is the largest emit (about 6 s, 3.7 GB) | `yarn build:packages --force` 106 s → 114 s; core tarball +8.1 MB of `.d.ts` (182 MB unpacked) |
| Large declarations for generated data-URI assets (`ui/src/assets/*.generated.ts`) | Low | Consumers | Consumers already parse the same literals from sources today | Follow-up: widen to `string` |
| Enterprise packages still point `types` at sources | Low | Enterprise consumers | Their imports of other packages resolve declarations; follow-up by the core team | Enterprise sources still checked by consumers that import them |

## Final Compliance Report

- Tenant scoping, encryption, ACL, events and APIs: unaffected.
- No new production dependencies; `typescript` and `glob` are already used by the build scripts.
- No generated files edited by hand; no user-facing strings.
- Backward compatible: same import paths and runtime files; consumers read declarations instead
  of sources.

## Changelog

### 2026-12-29
- Merged `main`. Packages and subpaths added since now use the same shape: 637 condition objects in
  87 packages. Enterprise packages are left out completely, as CONTRIBUTING.md now asks.
- Three more exports got written-out types (TS4058): `loadEvidence` and `loadEvidenceBatch` in
  `eudr/lib/evidence.ts`, and `GET` in `workflows/api/instances/[id]/steps/route.ts`.
- The inbox_ops proposals route moved to `packages/inbox-ops`; its annotation moved with it.
- The upgrade note is a fragment in `upgrade-notes/unreleased/`.
- The CLI generators skip `.d.ts` files. In a standalone app they scan `dist`, where
  `api/get/tenants/lookup.d.ts` was picked up as a route next to `lookup.js`.
- Turbo typecheck inputs no longer list `dist/**/*.d.ts`: the monorepo type-checks from sources, so
  a package build must not change the typecheck cache key.

### 2026-12-10
- Initial specification and implementation (#7701, design proposed in the issue): declaration emit
  in `buildPackage`, `types` on `./dist/**/*.d.ts`, `@open-mercato/source` with
  `customConditions` for the monorepo, the two annotations, the manifest guard, the jest resolver
  and create-app inventory generator on the new condition. 431 condition objects in 80 packages;
  `packages/enterprise` left to the core team.
- Measured on a production standalone app (TypeScript 6.0.3, 45 packed packages from this branch,
  same tsconfig, cold `tsc --noEmit`): sources 18,416 files, 134.6 s, 10.4 GB heap, 10.6 GB RSS,
  28 errors (22 inside framework sources); declarations 14,547 files, 63.1 s, 6.3 GB heap, 6.7 GB
  RSS, 6 errors (the app's own, identical in both runs).
