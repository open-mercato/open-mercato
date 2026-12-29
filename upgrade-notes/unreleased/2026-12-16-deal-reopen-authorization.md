---
pr: 12982
spec: .ai/specs/2026-11-24-deal-reopen.md
---

## Deal reopening requires the reopen grant (#12982, supersedes #12878)

Generic deal updates and audit undo that change a closed deal to open now require both `customers.deals.manage` and `sales.reopen` in the deal's tenant and organization. Deal editors and integration accounts previously using generic status/outcome writes or undo to reopen without the grant receive `403` before mutation. Ordinary edits and undo that keep a deal closed remain available.

Client authors: handle `403` without retrying through another update, import, AI, Kanban, or undo path. Use the existing dedicated reopen action when selecting an open destination, with both grants. Continue sending the expected `updatedAt` header; generic status/outcome writes now compare it again after locking the row and can return the standard `409`.

Operators: review roles and integration accounts in each affected organization, then explicitly assign `sales.reopen` to actors intended to reopen deals. Existing `sales.*` and `*` grants follow normal wildcard policy; `customers.*` alone does not grant reopening. Audit undo also retains its existing actor, scope, and `audit_logs.undo_self` requirements. No schema migration, data conversion, or credential replacement is required; existing stored deals and credentials remain usable.

There is no opt-out retaining the vulnerable authorization behavior. This security tightening ships on `main` and `release/v0.11.x` under the Emergency Security Exception recorded in `upgrade-notes/security-exceptions/2026-12-16-deal-reopen-authorization.md` (`waiver_by: "@pkarw"`).
