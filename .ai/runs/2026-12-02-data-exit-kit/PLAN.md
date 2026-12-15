# Execution plan — data-exit-kit

**Date:** 2026-12-02
**Branch:** feat/data-exit-kit
**Source spec:** .ai/specs/enterprise/2026-11-25-data-exit-kit.md (lands via spec PR #10669)
**Issue:** #10671
**Claim run id:** data-exit-kit-20261202T1051Z

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Shared data-exit declaration contract (types + zod) | inline | done | 534afb1da1 |
| 1 | 1.2 | Generator collects data-exit.ts into Module.dataExit + collector | inline | done | 7b0ff242f1 |
| 1 | 1.3 | Decoupling test: modules boot without data_exit | inline | done | 6561d1e11a |
| 2 | 2.1 | Scaffold data_exit module, ACL, setup, enable flag + template sync | inline | done | 265e3c6a74 |
| 2 | 2.2 | Entities, migration and record-access helper | inline | done | 6bc66a91ae |
| 2 | 2.3 | Scope resolution with parent rules | inline | done | bff55ea02b |
| 2 | 2.4 | Secrets denylist with guard test | inline | done | a6ad5d8d92 |
| 2 | 2.5 | Default table-json exporter (encrypted and plain) | inline | done | 46d59a5355 |
| 2 | 2.6 | Streaming ZIP part writer with cap and oversize parts | inline | done | 88700b3446 |
| 2 | 2.7 | Planner, estimator and manifest | inline | done | 18f9154980 |
| 2 | 2.8 | Run executor to a local directory and CLI estimate/export | inline | done | 28ad305d56 |
| 3 | 3.1 | Optional streaming methods on StorageDriver (local + S3) | inline | done | b0b896d7de |
| 3 | 3.2 | Queue worker with checkpoint-at-seal and resume | inline | done | 7fae765bb5 |
| 3 | 3.3 | Progress job, heartbeat, cancellation, events and notifications | inline | done | ae5c599844 |
| 3 | 3.4 | Scheduled dispatch-due and expire workers | inline | done | 6b38190bc4 |
| 4 | 4.1 | API routes: estimate, runs, detail, cancel, resume | inline | done | 1349e1bc1a |
| 4 | 4.2 | Part download route with audit log | inline | done | bbf2e22562 |
| 4 | 4.3 | Runs list page | inline | done | 5c16f8551b |
| 4 | 4.4 | New data exit page with dry run | inline | done | 4cbfd67941 |
| 4 | 4.5 | Run detail page | inline | done | 8afb4f3e28 |
| 4 | 4.6 | Playwright integration tests TC-DATAEXIT-001..005 | inline | done | 1114ad3ff6 |
| 5 | 5.1 | Module declarations: query_index + attachments exclusions (entities, sales, audit_logs keep defaults) | inline | done | 1613225aa9 |
| 5 | 5.2 | Docs page for the Data Exit Kit | inline | done | c8380e7341 |
| 5 | 5.3 | Archive Delta into capability spec data-exit-run | inline | done | 13af8a738d |
| 5 | 5.3-ds-fix | Label the part size cap as max part size | inline | done | df415ae239 |
| 5 | 5.3-gate-fix | Icon registry, ACL titles, notification category/docs rows, sort comparator, TC-003 combobox | inline | done | d7cf64494d |
| 5 | 5.3-review-fix | Merge main; lease fencing, plain RBAC, runtime secret columns, strategy readRows, estimator/attachment scope | inline | done | 71b3db1e58 |

## Goal

Ship the Enterprise `data_exit` module so a superadmin (by default) can queue or schedule a resumable, streamed background export of one tenant or one organization into size-capped ZIP parts (JSON Lines), in `encrypted` or `plain` mode, optionally with stored files, with a dry run, live progress, audited downloads and expiry.

## Scope

- OSS: inert declaration contract `@open-mercato/shared/modules/data-exit`, generator collection of `data-exit.ts` into `Module.dataExit`, additive optional `readStream`/`storeStream` on `StorageDriver`, side-effect-free `data-exit.ts` declarations in a few modules.
- Enterprise: new module `packages/enterprise/src/modules/data_exit/` (entities + migration, engine libs, CLI, workers, API, backend pages, i18n, events, notifications, ACL/setup).
- App wiring: `OM_ENABLE_ENTERPRISE_MODULES_DATA_EXIT` in `apps/mercato/src/modules.ts`, mirrored to the create-app template.
- Docs page + capability spec archive.

## Non-goals

- GDPR subject export (#10673) and admin-panel backups (#10672).
- Archive-level encryption of ZIP parts (spec Q4 follow-up).
- Recurring exits (spec Q6).
- Committing the spec file itself — it lands through spec PR #10669.
- The DSR-engine "Superseded by" note (already in spec PR #10669).

## Decisions under ⚠ NEEDS HUMAN CONFIRMATION (implemented with recommended defaults)

- Q2 — `data_exit` supersedes the planned `privacy export-tenant`.
- Q3 — allow-by-default field policy with a hard secrets denylist and a guard test.
- Q4 — no archive encryption in v1.

The PR stays draft until a maintainer confirms these.

## Implementation Plan

### Phase 1 — Contract (OSS)

- **1.1 Shared data-exit declaration contract (types + zod)** — `packages/shared/src/modules/data-exit.ts`: `DataExitScope`, `DataExitMode`, `DataExitBatch`, `DataExitContext`, `DataExitStrategy`, `DataExitModuleDeclaration`, zod schema and `validateDataExitDeclaration(moduleId, decl)`; unit tests for id shape, own-module claims, duplicate claims.
- **1.2 Generator collects data-exit.ts into Module.dataExit + collector** — resolve `data-exit.ts` next to `encryption.ts` in the module-registry emitters, add to structural convention files, `Module.dataExit?`, `getDataExitDeclarations(modules)`; generator tests.
- **1.3 Decoupling test: modules boot without data_exit** — Delta `Frozen by:` test case "modules boot without data_exit" in `packages/core/src/__tests__/module-decoupling.test.ts`.

### Phase 2 — Engine core

- **2.1** scaffold (index, acl, setup superadmin-only, di, i18n, modules.ts flag, template sync).
- **2.2** entities `data_exit_runs`, `data_exit_run_items`, `data_exit_parts`, `data_exit_part_files` + migration/snapshot; record-access filter helper + tests.
- **2.3** `lib/scope.ts` + parent-rule resolution + tests (org exclusion of tenant-shared rows).
- **2.4** `lib/secretsDenylist.ts` + guard test over ORM metadata.
- **2.5** `lib/tableJsonExporter.ts` keyset paging, per-batch read, encrypted/plain + tests.
- **2.6** `lib/zipPartWriter.ts` streaming ZIP64 parts, cap, JSONL continuation, oversize + tests.
- **2.7** `lib/planner.ts`, `lib/estimator.ts`, `lib/manifest.ts` + tests.
- **2.8** run executor writing to a local directory; CLI `estimate`, `export --out`, `status`, `resume`.

### Phase 3 — Background runs

- **3.1** additive optional `readStream`/`storeStream` on `StorageDriver`, local + S3, fallback; tests.
- **3.2** worker `data_exit:run` with checkpoint-at-seal and resume; failure-injection test.
- **3.3** progress job, heartbeat, cancellation, events, notifications.
- **3.4** `dispatch-due` schedule (soft-optional scheduler) and `expire` worker.

### Phase 4 — API & UI

- **4.1** routes with zod/openApi/guards and record-access filter.
- **4.2** part download route streaming zip + action-log audit.
- **4.3–4.5** list, new (dry run), detail pages + i18n.
- **4.6** Playwright TC-DATAEXIT-001..005, API fixtures with teardown.

### Phase 5 — Module strategies & docs

- **5.1** `data-exit.ts` declarations (entities, sales, attachments, audit_logs, query_index) + tests.
- **5.2** `apps/docs/docs/enterprise/data-exit.mdx`.
- **5.3** archive Delta → `.ai/specs/capabilities/data-exit-run.md` (`docs(spec): archive delta of data-exit-kit`).

## Risks

- Very large scope for one run; plan is resumable via `om-auto-continue-pr-loop`.
- New ZIP dependency may be needed (Ask-First: production dependency) — prefer an existing dependency; otherwise document in the PR's Decision-needed section.
- Plain mode exports decrypted PII — gated by `data_exit.export_plain`, superadmin-only defaults.

## External References

None.
