---
surface: 'PUT /api/customers/deals and customers.deals.update audit undo authorization'
classification: STABLE
pr: 12878
spec: .ai/specs/2026-11-24-deal-reopen.md
---

## Deal reopen authorization exception proposal (2026-12-16)

Status: PENDING — no core-team waiver granted. Applies to source #12878 and its repository-generated release/v0.11.x backport. The earlier manual backport #12880 was closed without merging; the original source PR carries `backport release/v0.11.x`. Merge remains blocked under BACKWARD_COMPATIBILITY.md, Emergency Security Exception condition 5.

Qualifying argument: the previously accepted generic closed-to-open update, and restoration of an open snapshot through closure undo, are themselves the authorization bypass reported in #11498. An actor possessing deal management and ordinary self-undo can reopen without the separately delegated `sales.reopen` grant. Retaining that accepted authorization behavior for a bridge release, even behind a flag, keeps the same bypass reachable. The correction removes only permission-free closed-to-open transitions, using the existing scoped, wildcard-aware RBAC service before mutation under a row lock; unrelated editing remains available.

Migration: clients handle 403, operators explicitly grant `sales.reopen` to intended users and integration actors in the affected organization. Existing wildcard/disabled-feature policy still applies. No schema, stored credential or data migration. See `upgrade-notes/unreleased/2026-12-16-deal-reopen-authorization.md` for client and operator instructions and the linked spec for the reconciled contract. Supplied optimistic versions are rechecked after locked status/outcome refresh.

Required human decision: a member listed in `.github/core-team.json` must review the qualifying argument and explicitly acknowledge by their own named comment or review on the source PR and on the automated backport once created that the exception waives deprecation steps 1–3 for this authorization surface, including its release/v0.11.x backport. The source and automated backport must carry the `security` label. Record the approving member and comment/review URLs here after approval; do not populate `waiver_by` until then. Neither this proposal, issue report, automated review nor technical tests grants the waiver. Steps 4–5 remain required; no review or QA gate is waived.
