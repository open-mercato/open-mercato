---
pr: 13164
spec: .ai/specs/2026-03-19-checkout-simple-checkout.md
---

## Sales: a checkout quote's approval is recorded server-side and re-checked at public acceptance (#13164)

**Additive.** Checkout (Release 5 step CH6a) will write the claim; nothing writes it yet, so no quote is gated after the upgrade.

- **Schema (additive):** `sales_quotes.approval_requirement` (jsonb, null). No backfill: existing quotes keep `null`, and a quote with `null` is not gated.
- **`metadata.pendingApproval` is a reserved quote-metadata key.** `sales.quotes.create` and `sales.quotes.update` (and `POST`/`PUT /api/sales/quotes`) strip it from the stored `metadata`. It is honoured only from a trusted system caller (`systemActor: true` with no `auth`, as `buildTrustedCommandContext({ actorType: 'system' })` builds), which records `{ required, approvalId }` with the approval's subject and company, the quote's buyer and the quote's delivery charge at creation in `approval_requirement`. A staff or API-key caller's claim is ignored. Code that kept its own data under `metadata.pendingApproval` on quotes must move it to another key.
- **New answer on `POST /api/sales/quotes/accept`:** `409 { error, code: "quote_requires_approval" }` when the quote requires approval and the `customer_groups` approval it names is not `approved`, is in another currency, belongs to another subject or company, the quote now names another buyer, or the quote's grand total gross exceeds the approved amount plus the delivery charge the quote was created with. The approval is read through the acceptance transaction; the quote stays `sent`. The route fails closed when `customer_groups` is not registered. Staff conversion (`POST /api/sales/quotes/convert`) is not gated.
- **Legacy flag fails closed:** a quote that already carries `metadata.pendingApproval.required === true` from before this release, with no `approval_requirement`, answers `409 quote_requires_approval` at public acceptance. A quote update that sends `metadata` strips the key and moves the flag into `approval_requirement` as an unbound requirement, so the quote stays refused at public acceptance. Convert such a quote from the back office.
- **Public quote page:** `/quote/[token]` now shows the server's refusal message for every acceptance failure (for example the new 409 text or "Quote not found."), and the generic "Failed to accept quote." only when the server sent no message or an `[internal]` one.
- New i18n key: `sales.quotes.accept.requiresApproval` (five locales).
