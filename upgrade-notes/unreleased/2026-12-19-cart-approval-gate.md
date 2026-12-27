---
pr: 13348
spec: 2026-08-14-cart-module
---

## Cart: purchase-approval gate in `cart.lock` and a live `requiresApproval` (#13348)

No database migration. No UI change.

- With `customer_groups` enabled, every command that changes a cart's totals recomputes `requiresApproval` from the buyer's group terms (`approvalRequiredAbove`, compared exactly against the goods gross in the terms currency, or in the organization's base currency when the group sets none). The flag shows in `GET /api/cart/current`, in the admin cart list with its `requiresApproval` filter, and in the admin cart detail. A guest cart is judged against the tenant's default group (D-R5-12). There is no backfill: an existing cart shows `requiresApproval: false` until its next totals change (any line write or re-price).
- `cart.lock` and `cartService.lock` with `purpose: 'order'` (the default) can now refuse a fresh lock with `409 approval_requires_identified_buyer` (the cart requires approval and has no `customerUserId`) or `409 cart_requires_approval` (no approved approval in the cart currency covers the goods gross; the body carries `approval` or `null`, `amountGross` and `currencyCode`). These are new answers of a STABLE DI method: a checkout caller should show them as "approval needed". `purpose: 'quote'` and lock extensions are not gated. The refusal keeps the re-priced totals and the flag; only an approval whose subject is that cart qualifies. A refusal on the same holder's lapsed lock leaves that lapsed lock in place, as `cart_has_unavailable_lines` does, so checkout should unlock the cart after `cart_requires_approval`.
- Without `customer_groups` nothing changes: `requiresApproval` stays `false` and the lock never refuses for approval.
- The cart module declares `customer_groups` in `optionalRequires` and reaches it only through `tryResolve`; it does not import from it.
- `buildRecomputeCartTotalsPhase` (`@open-mercato/cart/modules/cart/lib/reprice`) gains a trailing optional `em` argument: pass the transaction's `em` so the terms read runs on its connection. The new `@open-mercato/cart/modules/cart/lib/approvalGate` exports are internal helpers of the cart module, not a contract surface.
