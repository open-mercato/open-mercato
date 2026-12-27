---
pr: 13312
spec: 2026-08-14-cart-module
---

## Cart: proposal carts can be authored, rejected, expired and purged (#13312)

No database migration. No HTTP route yet. Event payloads are additive.

- New in-process commands `cart.proposal.create` and `cart.proposal.reject` (`@open-mercato/cart/modules/cart/commands/proposal`). Nothing in the app dispatches them yet; the `/api/cart/proposals*` routes follow in a later release, and their input becomes a stable contract then. `cart.proposal.create` needs the `cart.proposals.author` feature and a server-resolved `buyerContext`; it never trusts a request body for the buyer identity, the scope or the author.
- `cart.proposal.created`, `cart.proposal.rejected` and `cart.proposal.expired` are now emitted as persistent events with `{ proposalCartId, targetCartId, tenantId, organizationId, authoredByActorType, authoredByActorId, lineCount }`; `rejected` adds `rejectedBy` (`buyer` or `author`).
- `cart.cart.purged` now carries `tenantId` and `organizationId`, and its `kind` can be `proposal`: the daily purge removes rejected and expired proposal carts 90 days after they were resolved.
- `cart.cart.merged` and `cart.cart.adopted` are now persistent events (payload unchanged).
- `cart.line.visibility_rejected`'s `triggeredBy` gains the value `proposal_create` (lines a proposal author could not add for the buyer's assortment scope; the event names the target basket).
- The hourly `cart:expire` worker also expires proposal carts at their own TTL. Its basket and proposal sweeps run independently: one failing no longer stops the other, and the job still retries.
- The daily purge skips a basket that a proposal cart still points at, and removes it on a later run once that proposal is gone. Before this change such a basket would have failed the purge on the `proposed_to_cart_id` foreign key.
- New exports, internal to the cart package (no compatibility promise beyond the package path): `sweepExpiredProposals` (`lib/sweepers`), `EMPTY_CART_TOTALS` (`commands/cart`), `resolveProposalAuthor` (`commands/proposal`) and the `commands/lines` pricing helpers the proposal command shares with `cart.lines.bulkAdd`.
