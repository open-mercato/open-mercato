# Execution Plan: Group Reworked Security, Concurrency, Data-Sync, Catalog, and MFA Fixes

**Slug:** `group-rework-enterprise-security-fixes`
**Branch:** `fix/group-rework-enterprise-security-fixes`
**Original base:** `origin/main` (`569bf51ea1`)
**Synced base:** `origin/main` (`50a0d1f9a1`)
**Engine:** `om-auto-create-pr` (steps: 14, `--loop: no`)

## Goal

Consolidate the maintainer-approved (`@pkarw`) reworked security-hardening, concurrency, data-sync, catalog, enterprise, and test-stability PRs (`#9838`, `#11015`, `#12219`, `#9971`, `#10186`, `#11646`, `#11021`, `#12470`, `#10962`, `#10286`, `#11253`) onto `origin/main` with all outstanding review and QA blockers resolved, full authorship preserved via `Co-authored-by` trailers, and all upgrade notes and BC security exception waivers filed as fragments under `upgrade-notes/unreleased/` and `upgrade-notes/security-exceptions/`.

## Scope

### In Scope
- **Phase 1**:
  - `#9838` (`Closes #9145`): Enterprise MFA self-management step-up and verified Email OTP enrollment (reconciled post-`#11510`/`#10880`/`#8987`, review fixes, upgrade note + `@pkarw` security exception).
  - `#11015` (`Closes #8950`): Audit replay history ordering with subclass BC preserved, stranded `redoing` crash/settlement recovery, and 2-action native concurrency test.
  - `#12219` (`Closes #8070`): Catalog versioned product offer-set writes with Enterprise Record Locks consecutive-save regression fixed + test + upgrade note.
- **Phase 2**:
  - `#9971` (`Closes #9146`): Customer custom domains TXT proof migration & enforcement, `packages/ecommerce` storefront re-register fix, guard container cleanup, 5-locale i18n, rollback test, upgrade note + `@pkarw` security exception.
  - `#10186`: Payment gateway actionable capture reconciliation, High A04 receipt lock/uniqueness scoping fix, QA fixes (receipt reuse, draft preservation, Polish decimal-comma parsing, org scoping), upgrade note.
  - `#11646` (`Closes #11491`): Mutation guards on dictionary and bulk deal writes, `#12028` org scoping preserved, route-vs-command TOCTOU eliminated, final rewritten bulk deal IDs authorized, `example/data/guards.ts` mirrored in create-app template.
- **Phase 3**:
  - `#11021` (`Closes #10923`): Data-sync overlap prevention fixing all 5 review blockers (CI-wired PG concurrency test + HTTP concurrency test, `sync-akeneo` first-import race, `sync_excel` settings mutation before admission, stale incremental cursor, `progress.job.created` after commit).
  - `#12470` (`GHSA-vcgm-vwq6-v4ff`): WMS full tenant + organization scoping across inventory balance lookups, `requireWarehouse`, `requireLocation`, ASN/putaway/inventory-actions, and `loadScopedCatalogProductId`, upgrade note + `@pkarw` security exception.
  - `#9011` landed directly on `main`. Its migration, regression test, and upgrade note are inherited from the base.
  - `#10962` (`Closes #10913`): CLI randomized managed test bootstrap credentials reconciled with `#12349`/`#12399`, 69–72 char policy + cross-process attach/login test.
  - `#10286`: Staff integration test `403` word-boundary regex fix (`TC-TT-017.spec.ts`, `statusPatterns.ts`, unit test).
  - `#11253`: Create-app template `typecheck.mjs`/`ci.mjs`, 5GB heap cap in `package.json.template`, `TC-CACC-AUTH-LINK-001` queue drains.
- **Phase 4**: Full validation gate and `om-auto-review-pr --autofix` pass.

### Non-Goals
- Do NOT directly edit `UPGRADE_NOTES.md`, `BACKWARD_COMPATIBILITY.md`, or `.ai/lessons.md`.
- Do NOT commit original PRs' `.ai/runs/*` files.
- Do NOT close the 12 original PRs (handled by parent after QA + external review).
- Do NOT downgrade security enforcement on `#12470` or skip Enterprise Record Locks consecutive-save compatibility on `#12219`.

## Risks
- Large cross-package consolidation touching `core`, `enterprise`, `ecommerce`, `shared`, `ui`, `cli`, `ai-assistant`, `sync-akeneo`, `create-app`, and the `customer_accounts` database migration. Mitigated by porting step-by-step with targeted Jest suites per step, verifying MikroORM migration snapshots/timestamps, and running the full validation gate + authoritative code review.

## Progress

PR: #12786

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Enterprise Security, Audit Replay & Catalog Offer-Set Writes

- [x] 1.1 Port #9838 (enterprise/security): step-up and verified Email OTP enrollment + review fixes + notes — 53880ce989
- [x] 1.2 Port #11015 (audit_logs/shared/enterprise): replay history ordering + BC/crash recovery/concurrency test — a7494ee53a
- [x] 1.3 Port #12219 (catalog/enterprise): versioned product offer-set writes + fix Record Locks consecutive saves — 9cfd2225ad

### Phase 2: Custom Domains TXT Proof, Payment Reconciliation & Mutation Guards

- [x] 2.1 Port #9971 (customer_accounts/ecommerce): legacy custom domain TXT proof + review fixes + notes — dc83462afc
- [x] 2.2 Port #10186 (payment_gateways): actionable capture reconciliation + A04/QA fixes + upgrade note — 572320d40d
- [x] 2.3 Port #11646 (crud/customers/dictionaries): mutation guards on dictionary and bulk deal writes + review fixes — 0c84d7e672

### Phase 3: Data Sync Overlap, WMS Org Scoping & Platform Hardening

- [x] 3.1 Port #11021 (data_sync/sync-akeneo/sync_excel/progress): prevent overlapping sync runs + 5 review fixes — ae1148a76d
- [x] 3.2 Port #12470 (wms): full tenant + org scoping on inventory balances, warehouse/location, and catalog variants + notes — 67ed9f6e74
- [x] 3.3 Port #9011 (ai-assistant): superseded by the merge to `main` — 8ab44e8856
- [x] 3.4 Port #10962 (cli): randomized managed test bootstrap credentials + password policy + cross-process test — 930cdf42e0
- [x] 3.5 Port #10286 (staff): 403 word-boundary regex fix + statusPatterns helper and unit test — c315699c98
- [x] 3.6 Port #11253 (create-app/customer_accounts): template scripts, 5GB heap cap, and queue drains — 555768c4c2

### Phase 4: Validation & Authoritative Code Review

- [x] 4.1 Run full local validation gate (packages, generate, i18n, template sync, boundaries, typecheck, Jest, eslint, build:app) — 14ba14f079
- [x] 4.2 Run om-auto-review-pr --autofix, apply labels, summary comment, and mark PR ready — 4b19c75009

### Phase 5: Independent review and QA fixes

- [x] Sync `main`, keep its #9011 backfill, and reconcile #12771 with the WMS scope fix — 63a58d2ce4.
- [x] Fix production MFA error mapping and add a cross-realm regression — d9c0504925.
- [x] Scope WMS lot references and receipt history — 59d21e7b93.
- [x] Correct audit claim recovery, sync admission, domain upgrades, payment evidence, catalog queries and record-lock behavior found in independent review.
- [x] Sync `main` (`50a0d1f9a1`, including `#12956` CRM preset boot fix) and pass full local validation gate — 7bdb04c5f1.
- [ ] Verify the final head in hosted CI and repeat production MFA QA.
