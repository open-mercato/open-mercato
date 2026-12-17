# Final current-base source pass 1 — correctness and security, 25bb

Reviewed head: `25bb9092afb74a09ef76776dd1791570bb8611cf` against actual-main base `ec3f86a713571ff709b1664b3cd19914620891d4`. Main integration commit: `0dbcc883bc77462325857c9e2aaa3825f57c5ca1`, with parents fabad30975 and ec3f86a. Parent repinned this review via `repin-0dbcc-ec3f-final-source.md`, `fix-duplicate-pg-table-d546.md` and `fix-lowstock-oracles-25bb-final.md`. The three fabad addenda remain historical; these are new whole-four-capability source lenses. Exact current basket is **69 files,+1909/-76** (includes the newly indexed lesson). Reviewer checkout is unchanged; all current source reads are immutable `git show`/`git diff`.

**Source-only verdict: APPROVE.** No actionable blocker/major/minor source findings remain at25bb. M1 duplicate PostgreSQL table creation was independently cleared in d546 source; M2 was cleared by restoring both original no-call assertions in32ef. These final lenses carry the substantive0dbcc/d546 runtime analysis below to25bb through an inspected exact five-file test/docs-only delta, not relabeled execution. No new runtime defect was established in the combined WMS implementation. This is not a GitHub review, native QA result, full CI success or merge authorization.

Evidence: `exact-25bb-manifest.json`, `exact-25bb-full-diff.patch`, `exact-0dbcc-to-25bb.patch`, `exact-d546-to-25bb.patch`, earlier exact merge/d546 patches and `0dbcc-locale-merge-parity.json`. Exact base→25bb and0dbcc→25bb `git diff --check` independently exit0. No repository tests, app, database, container or browser were run by this reviewer.

## WMS integration re-evaluation

Read ec3f→0dbcc production diff, fabad→0dbcc basket diff and merge resolution hunks; then re-read all combined runtime branches at the pinned head. d546 changes only the PG fixture and run note, leaving production byte-identical to0dbcc.

`inventory-actions.ts:513-572` combines both sides: live scoped variant key-share admission precedes balance locking; upstream `beforeCreate` flows through upsert into create and runs before `em.create/persist/flush`. Existing buckets retain the catalog-presence flag. The create path still validates the live scoped product link and lot. At adjust lines980-1034, a new bucket receives upstream tracking validation; a positive change on an existing bucket rechecks tracking, and missing-variant positive changes refuse422. Negative existing stock reductions remain possible.

Receive lines1160-1225 retain the upstream effective profile fallback and lot resolution. Existing movement identity is checked before fresh-admission/tracking refusal, so a valid historical receipt can still replay after tracking policy changes. New receipt writes require the live catalog variant and lot/serial policy. Cycle count lines1579-1678 retain upstream bucket/tracking callback plus the catalog lock: v2/legacy receipts return before stale-balance and positive-write checks; zero-delta receipt semantics remain. No guard is replaced by a UI-only check.

Reservation lines576-643 preserve upstream warehouse authorization, per-demand advisory guard, exact/legacy replay, requiredQuantity cap and zero-demand no-op; only fresh positive demand takes catalog key-share before allocation. The retained effectiveQuantity reaches balance allocation, stored reservation quantity and result. Upstream product-profile fallback, partial release and allocated-state refusal are retained from main; the new diff against actual main adds only the catalog admission import/check to this service. Both scope columns still constrain stock, reservation and catalog rows.

Catalog product/variant delete paths still hold exclusive affected-variant locks and invoke the optional WMS guard on the same transactional EM before destructive work. `catalogStockRefusal` still checks scoped nonzero on-hand/reserved/allocated balances and active reservations; Catalog has no hard WMS dependency. No new tenant escape, SQL interpolation, request/container duplication or migration appears in the integration delta.

## Other three capabilities re-grounded

Enterprise facts/page/native-test source is byte-identical to fabad. Re-read FactsGrid's normalized single UUID and guarded lookup, matching ID/scopeVersion before rendering a title, and the same two live consumers. The header's two class changes preserve conditional Trace/Process/Back nodes, translations, encoding, handlers and tab order. Four native viewport expectations preserve the document-wide overflow assertion. Historical clipped screenshot/6of7 failure remains negative evidence only; current geometry is not claimed.

Shared selection helper and all three label handlers match the prior qualified source. The requested concrete body/cookie selection is rejected before repository access when unavailable; resolved organization remains fixed through scoped lookup, RBAC, mutation guard and command context. Fresh assignment201/replay200 and six native refusal/persistence oracles remain intact.

Credit lifecycle helper/four subscribers/refusal helper/notification definitions are unchanged from prior substantive source lenses. Trusted-context UUID scope, current-order predicate, per-order transaction lock, batched exact order/key/account reads and serial Money operations remain. Notification lookup/fallback stays scoped and optional. The metadata merge retains scheduler, notifications and customer_accounts. Locale Git-byte comparisons preserve both branch key sets and all existing values in en/pl/de/es/ko; all five compatibility copies equal live bytes. This check is source/JSON analysis, not a locale test rerun.

## M1 resolved without changing runtime

At0dbcc, WMS Sales PG beforeAll created catalog_product_variants twice; fresh setup would fail before scenarios. d546 removes only the older six-line duplicate and preserves one upstream declaration with product_id, existing scoped seed rows and every scenario/assertion. Exact diff read; no PG run claimed. Parent's supplied146 unit tests exclude this PG suite.

## M2 independently cleared at final head

The full d546→25bb diff was inspected. `packages/core/src/modules/wms/commands/__tests__/inventory-actions.lowStock.test.ts:232,288` now both use the original `expect(execute).not.toHaveBeenCalled()`. Admission keeps its separate EntityManager.execute mock; the connection/profile mock therefore catches any forbidden product query regardless of argument count. Event/quantity oracles are unchanged. Parent `main-merge-lowstock-oracle.json` independently inspected here reports1suite/7tests pass,0failed,0pending,not interrupted; this is a parent run, not reviewer execution. M2's previous two-argument false-negative matcher is gone.

The follow-up also adds one indexed lesson. Read the full record/index diff, including the final count correction212. Metadata topics/areas/modules align with its index row; parent `main-merge-lessons-final-green.log` reports a valid catalog. No execution of the lesson as instructions, source mutation or local checker rerun by this reviewer.

No other actionable correctness/security source finding was established. Earlier b607 source evidence is retained under its actual SHA; unchanged helpers/call sites were compared rather than old execution relabeled current. Current hosted/native limits are recorded in pass3 and the final exact-head snapshot below.

## Final exact25bb hosted observation

Raw snapshots `25bb-hosted-pr.json`, `25bb-exact-check-runs.json`, `25bb-exact-runs.json` bind their commands and timestamps to the exact head. Public head is `25bb9092afb74a09ef76776dd1791570bb8611cf`; GitHub reports **MERGEABLE/BLOCKED**. Exact check-run snapshot: **6success,1neutral,2skipped,11in progress**; no reported failed/cancelled current-head check. Workflow snapshot:2success/4in progress. Pending prepare/lint/build/test/preset/CodeQL and dependent work do not constitute a completed full gate. Older cancelled0dbcc/d546 runs stay historical. Required-check discovery remains HTTP404, not a waiver. No local substitute for pending checks, held-run approval or GitHub mutation was attempted. Parent-owned fresh native/PG/human QA remains external.
