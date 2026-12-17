# QA round 1 — PASS

Current source/proposal build: `ecf1b6f0b6710231b8533873aebe10939c5bf8d2`; actual-main base: `ec3f86a713571ff709b1664b3cd19914620891d4`. Six unchanged native cases and21WMS/Sales+23credit real-PG tests executed at `25bb9092afb74a09ef76776dd1791570bb8611cf`. The proposal case was freshly executed at the current head with the central20s budget. All native cases are actual managed CLI/headless executions;0 retries, skips or flaky passes.

This combines retained unchanged-case evidence with one fresh proposal execution. It does **not** claim all seven cases ran at the new head. The entire25bb→current delta removes only inherited test.slow(); production, other cases, helpers, locks and config are byte-identical. Root explicitly authorized this scope carry.

| Capability | Expected and observed | Executed head |
|---|---|---|
| CRM labels | Allowed create/assign/unassign;6 invalid body/cookie selections422 with persisted-state invariance. PASS. |25bb|
| Catalog/WMS | API deletes409 while stock/reservations exist, succeed once cleared; UI refusal retains row. PASS. |25bb|
| Credit lifecycle | DELETE/undo and persistent workers restore only unsettled70 from reserve100/settle30, one/two cycles with exact ledger identities. PASS. |25bb|
| Proposal facts | Actual same-org title/tooltip,403 denied/wrong-org fallback, Polish desktop/390px no-overflow and visible actions. PASS at timeout20000ms, duration11267ms. |ecf1|

Additional actual real-PG:21WMS/Sales+23credit tests pass,0failed/pending at25bb. Current PG/source blobs unchanged. The older proposal60s result is historical only. An untouched main-baseline WMS UI test retains its existing60s budget; the other five carried cases use20s.

Raw: [six-case source report](25bb-native-results.json), [proposal20s report](proposal-native-results.json), [budget assertion](proposal-budget-validation.json), [WMS/Sales PG](25bb-postgres-core.json), [credit PG](25bb-postgres-credit.json), [exact scope parity](scope-parity.json).

Screenshots (actual source/build heads are encoded by proposal vs carried WMS evidence):
- [proposal-caseload-inbox-allowed.png](proposal-caseload-inbox-allowed.png)
- [proposal-proposal-detail-allowed.png](proposal-proposal-detail-allowed.png)
- [proposal-proposal-detail-pl.png](proposal-proposal-detail-pl.png)
- [proposal-proposal-detail-mobile-pl.png](proposal-proposal-detail-mobile-pl.png)
- [proposal-proposal-detail-denied.png](proposal-proposal-detail-denied.png)
- [proposal-proposal-detail-wrong-org.png](proposal-proposal-detail-wrong-org.png)
- [wms-stock-delete-ui-test-finished-1.png](wms-stock-delete-ui-test-finished-1.png)

Limits: scoped SQL arranges initial credit ledger; actual checkout/payment APIs and human monetary QA are not covered. CI remains a separate gate.

Screenshot limit: the WMS automatic test-finished image shows the refusal toast after fixture cleanup. Row retention and API visibility were asserted successfully before cleanup; the post-cleanup screenshot itself does not prove a retained row.
