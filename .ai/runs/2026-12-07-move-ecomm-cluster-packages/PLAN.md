# Move the eComm cluster out of `@open-mercato/core`

**Date:** 2026-12-07
**Slug:** move-ecomm-cluster-packages
**Branch:** feat/move-ecomm-cluster-packages
**Source spec:** `.ai/specs/2026-11-15-modularize-core-business-modules.md` (Phase 3 — Commerce, with the exception recorded below)
**Umbrella issue:** open-mercato/open-mercato#10144 (not touched by this trial run)
**Trial target:** fork `adeptofvoltron/open-mercato` (PR base `main`); upstream is not touched.
**Claim run id:** fba4d3c2-7075-49c1-9ad8-82616cb7a44c

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Scaffold the six workspace packages | inline | done | e06fd7bb79 |
| 1 | 1.2 | Move the six module directories out of core (pure renames) | inline | done | eb5320bd9a |
| 1 | 1.3 | Repoint imports, generated ids and package dependencies after the move | dispatch:capable | done | 7217f30a2e |
| 2 | 2.1 | Add deprecated core compatibility shims, manifest and compat test | dispatch | done | a3d8e784fc |
| 2 | 2.2 | Redirect legacy core activation of moved modules in the CLI resolver | dispatch | done | e4c10af5fc |
| 3 | 3.1 | Activate the packages in the app and the create-app template | inline | done | 6ab34e53c6 |
| 3 | 3.2 | Update Docker, CI, kernel-package lists and path allowlists | dispatch | done | 82c4214251 |
| 3 | 3.3 | Repoint cross-package tests and path tables to the new packages | dispatch | done | aba0489e0a |
| 4 | 4.1 | Document the move: AGENTS router, docs, UPGRADE_NOTES and spec changelog | inline | done | a19f1e7773 |
| 4 | 4.2 | Update module paths in eCommerce specs | dispatch:cheap | done | 3f418055f0 |
| 5 | 5.1-review-fix | Keep the i18n debt budget of modules moved out of core | inline | done | dca6e520e6 |
| 5 | 5.2-review-fix | Add earliest-removal=0.13.0 to the deprecated core re-exports | inline | done | 1ce499e516 |
| 5 | 5.3-review-fix | Keep the moved backend pages under the structural DS lint rules | inline | done | 3254c16464 |
| 5 | 5.4-review-fix | Publish package previews for the six new packages | inline | done | ebe3ebfdf4 |

## Goal

Move `cart`, `promotions`, `ecommerce`, `customer_groups`, `availability` and `assisted_selling` from `packages/core/src/modules/` into six workspace packages without changing behavior:

| Module id | Package | Folder |
|---|---|---|
| `cart` | `@open-mercato/cart` | `packages/cart` |
| `promotions` | `@open-mercato/promotions` | `packages/promotions` |
| `ecommerce` | `@open-mercato/ecommerce` | `packages/ecommerce` |
| `customer_groups` | `@open-mercato/customer-groups` | `packages/customer-groups` |
| `availability` | `@open-mercato/availability` | `packages/availability` |
| `assisted_selling` | `@open-mercato/assisted-selling` | `packages/assisted-selling` |

## Scope

- Package scaffolds modeled on `packages/checkout` / `packages/upgrade-actions`.
- `git mv` of each module directory, migrations and snapshots byte-for-byte.
- Import repointing; foreign `E.<module>` ids become literal constants; per-package `#generated` import map.
- Deprecated re-export shims for every non-test `.ts`/`.tsx` under `packages/core/src/compat/modules/<id>/`, explicit core exports `./modules/<id>` and `./modules/<id>/*`, a committed old→new manifest and a compat test.
- CLI resolver redirect: `{ id: '<moved>', from: '@open-mercato/core' }` resolves to the new package with a deprecation warning; a clear error when the package is missing.
- App activation, create-app template, Dockerfile/compose, CI, kernel-package lists, allowlists, cross-package tests.
- Docs: root AGENTS router, apps/docs, UPGRADE_NOTES, modularization spec changelog (pkarw's decision), eComm spec paths.

## Decisions (user, 2026-12-07)

- pkarw decided this move. The packages temporarily depend on `@open-mercato/core` like `@open-mercato/checkout`; this departs from the spec's "Immediate Thin-Core Dependency Topology" and is recorded in the spec changelog.
- Move only. The 40 cross-module entity imports and raw SQL on catalog/sales/customers/attachments tables stay; owner readers follow in separate PRs.
- `assisted_selling` moves (closes its keep-or-move question).

## Non-goals

- No change to module ids, table/column names, migrations, API URLs, events, ACL features, DI tokens, widget spot ids or notification ids.
- No decoupling of entity imports (separate PRs).
- No release-automation change, no npm publish, no official-modules pointer change.
- No change to upstream `open-mercato/open-mercato` (trial on the fork).

## Risks

- turbo may treat core's optional peers on the new packages as graph edges and report a cycle → fall back to no peer declaration, documented in UPGRADE_NOTES.
- Test-only cycles (promotions test → cart i18n; core tests → cluster) must be removed by moving the assertions.
- Generator double registration when legacy and new activation coexist → resolver redirect gives one provider per id; registries are checked.
- Very large diff (~690 renamed files + ~340 shims); commits are split so renames review separately.

## Implementation Plan

### Phase 1 — Move

#### Step 1.1 — Scaffold the six workspace packages
- `packages/<folder>/{package.json,build.mjs,tsconfig.json,jest.config.cjs,README.md,AGENTS.md,src/index.ts}` modeled on checkout; `files` like upgrade-actions; `publishConfig.access: public`; version from the release line; `#generated` imports map and generated build pass like core.
- Update `yarn.lock` for the new workspaces.

#### Step 1.2 — Move the six module directories out of core (pure renames)
- `git mv packages/core/src/modules/<id> packages/<folder>/src/modules/<id>`; cart/promotions `AGENTS.md` move with their modules.

#### Step 1.3 — Repoint imports, generated ids and package dependencies after the move
- Relative imports into other core modules → `@open-mercato/core/modules/<other>/...`; between cluster modules → `@open-mercato/<pkg>/modules/<id>/...`.
- Foreign `E.<module>.*` usages (5 files) → literal id constants.
- Package `dependencies` from the real import inventory; move the promotions → cart i18n assertion to avoid a cycle.
- Per-package typecheck and unit tests pass.

### Phase 2 — Compatibility

#### Step 2.1 — Add deprecated core compatibility shims, manifest and compat test
- One shim per non-test `.ts`/`.tsx` (excluding migrations) under `packages/core/src/compat/modules/<id>/`; `'use client'` and default export preserved; `@deprecated` JSDoc.
- Core exports `./modules/<id>` and `./modules/<id>/*`; optional peers.
- Manifest `packages/core/src/compat/moved-modules.manifest.json`; generator script in this run folder; `packages/core/src/__tests__/moved-ecommerce-modules-compat.test.ts`.

#### Step 2.2 — Redirect legacy core activation of moved modules in the CLI resolver
- `MOVED_CORE_MODULES` in `packages/cli/src/lib/resolver.ts`; deprecation warning; missing-package error; `module doctor` reporting; tests.

### Phase 3 — Wiring

#### Step 3.1 — Activate the packages in the app and the create-app template
- `apps/mercato/src/modules.ts` `from`; `apps/mercato/package.json` deps; `scripts/template-sync.ts`; template `package.json.template`; `yarn template:sync:fix`.

#### Step 3.2 — Update Docker, CI, kernel-package lists and path allowlists
- Dockerfile COPY lines and prebuilt-dist list; compose volumes; ci.yml pg-integration steps; core `test:pg-integration` regex; `scripts/lib/packed-kernel-modules.ts`; `eslint.ds.config.mjs`; `scripts/pagination-capped-allowlist.json`; `scripts/repo-wide-guards.mjs`; `scripts/agents-md-budget.baseline.json`; coupling baseline check.

#### Step 3.3 — Repoint cross-package tests and path tables to the new packages
- Core `__tests__` (process-registrar-callers, money-numeric-widening-migrations, path-table coverage tests, feature-policy roots); cli tests; search `entityTypeLabel.test.ts`; upgrade-actions tests.

### Phase 4 — Docs

#### Step 4.1 — Document the move: AGENTS router, docs, UPGRADE_NOTES and spec changelog
- Root `AGENTS.md` router; `apps/docs` cart/promotions/module-dependencies; `UPGRADE_NOTES.md`; modularization spec changelog + Phase 3 note.

#### Step 4.2 — Update module paths in eCommerce specs
- `packages/core/src/modules/<id>` → `packages/<folder>/src/modules/<id>` in live specs (not `implemented/`), one changelog line each.

## External References

- none
