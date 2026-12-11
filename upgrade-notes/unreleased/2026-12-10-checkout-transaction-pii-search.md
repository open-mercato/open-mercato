---
pr: 12179
spec: .ai/specs/implemented/2026-03-19-checkout-pay-links.md
---

## Checkout transaction PII search and relation labels (#12179)

**STABLE API behavior change; Emergency Security Exception acknowledged by `@pkarw`.** Spec: [checkout Migration & Backward Compatibility](../../.ai/specs/implemented/2026-03-19-checkout-pay-links.md#migration--backward-compatibility).

- **Clients without `checkout.viewPii`:** `GET /api/checkout/transactions?search=<email-or-name>` returns an empty page, without testing PII fields or search tokens. Search by an exact transaction UUID instead; the result remains masked. Authorized list search is unchanged.
- **All relation clients, including administrators:** `GET /api/entities/relations/options?entityId=checkout:checkout_transaction&labelField=email` now returns `400`. Omit `labelField` or use `id`; the default was already ID-only. Entity aliases resolving to the checkout transaction table follow the same rule. Read payer labels through an authenticated checkout list/detail route with `checkout.viewPii` instead.
- **Operators:** deploy the patched checkout and core packages together, update custom relation selectors, review intended PII grants, and discard cached email labels in clients without PII permission. Assess prior disclosure through relation labels or transaction search under your incident procedures. No database migration, reindex, data rewrite, credential rotation or new configuration is required.
- **Compatibility:** retaining unrestricted email labels or PII search matching as a bridge would retain the vulnerability. Deprecation steps 1–3 were [waived by @pkarw](https://github.com/open-mercato/open-mercato/pull/12179#issuecomment-7592754149) under the Emergency Security Exception. Rolling back restores the exposure.

- **v0.10 backport prerequisite (#12251):** the existing global-search transaction PII policy also requires the merged #12126 gate. The backport includes that two-file prerequisite so checkout-only readers keep link/template results while transaction results require both `checkout.view` and `checkout.viewPii`; `checkout.*` remains valid. No reindex or new configuration is needed.
