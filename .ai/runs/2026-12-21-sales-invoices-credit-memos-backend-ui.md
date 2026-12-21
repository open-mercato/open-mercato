# Execution plan — Sales invoices & credit memos backend UI (PR A: Phases 1–2)

Source doc: .ai/specs/2026-12-21-sales-invoices-credit-memos-backend-ui.md
Engine: om-auto-create-pr (steps: 11, --loop: no)

## Goal

Let staff find and open invoices and credit memos in the backend, with a read-only permission of their own, and link recurring orders' billing periods to them (#13504, part of #100).

## Scope

- Phase 1 (Read) and Phase 2 (Order tab) of the source spec, and the spec itself.
- Based on PR #12879's head (`feat/sales-recurring-orders-phases-2-3`): every phase needs its recurring tables, money rules and recurrence `GET`. The PR targets `main` and stays a draft until #12879 merges.

## Non-goals

- Phase 3 (issue whole-order invoice, credit in full, header edit and delete): PR B.
- Phase 4 (line editing) and Phase 5 (partial invoicing).
- PDF, email, accounting register.

## Implementation Plan

### Phase 1: Read
1. ACL: `sales.invoices.view`, `sales.credit_memos.view`, `dependsOn`, `setup.ts` grants, upgrade note.
2. Read gates on list routes and notes: *view*, with *manage* as the legacy alternative.
3. Search results open the new detail pages (`resolveUrl`); custom fields, search and note attachments stay on *manage* (spec D8).
4. List-route extras: `credited`, status and issue-date filters, order-number search.
5. Detail routes `GET /api/sales/invoices/{id}` and `GET /api/sales/credit-memos/{id}`.
6. Invoice and credit-memo list pages and sidebar entries.
7. Invoice and credit-memo detail pages.
8. Recurrence `GET` flags and billing-period links.
9. Integration tests TC-SALES-064 (API) and TC-SALES-065 (UI).

### Phase 2: Order tab
1. `OrderBillingDocumentsSection` and the *Invoices* tab on the order detail page.
2. Integration test TC-SALES-066.

## Risks

- View-only users do not see custom fields, note attachments or search results until the D8 follow-up spec lands.
- The PR diff includes #12879's commits until #12879 merges.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Read

- [x] 1.1 ACL view features, grants and upgrade note — d13ccd690a
- [x] 1.2 Read gates on list routes and notes — c6b7abeca3
- [x] 1.3 Search result links to detail pages — 9fc650919d
- [x] 1.4 List route filters and credited amount — c6b7abeca3
- [x] 1.5 Invoice and credit memo detail routes — 52a9065026
- [x] 1.6 List pages and sidebar — 611e7ad750
- [x] 1.7 Detail pages — d6666ff84d
- [x] 1.8 Recurring billing period links — d200acaa6d
- [x] 1.9 Integration tests TC-SALES-064 and TC-SALES-065 — 6e0cd9e7ec

### Phase 2: Order tab

- [x] 2.1 Order billing documents section and Invoices tab — d2ff581b18
- [x] 2.2 Integration test TC-SALES-066 — c498193c08
