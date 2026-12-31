---
pr: 14570
spec: .ai/specs/2026-09-22-assisted-selling.md
---

## Assisted selling: author, withdraw and re-author proposals (#14570)

No migration and no ACL change. Three staff routes are added. Each requires both `assisted_selling.proposals.author` and `cart.proposals.author` in the organization of the thread or proposal:

- `POST /api/assisted_selling/threads/:id/proposals` prices a list of lines for the thread's buyer into a new proposal cart and posts the optional note as the proposal's message. The body is `{ lines, note?, idempotencyKey }` (1 to 100 lines, the store's `maxProposalLines` applies, a positive decimal `quantity` string, an `idempotencyKey` of 8 to 128 characters). It answers `201`; repeating the same key with the same body answers `200` with the stored result, and with another body `409 idempotency_key_mismatch`. A rep who has not joined is joined first. The route answers `409 assisted_selling_unavailable` while the store's mode is `off` (the default) and `409 thread_closed` on a closed thread.
- `POST /api/assisted_selling/proposals/:id/withdraw` rejects the proposal cart and marks the proposal `withdrawn`. Only a `published` proposal can be withdrawn (`409 proposal_not_live` otherwise); this also works on a closed conversation. `updatedAt` is optional, in the body or the optimistic-lock header; a stale value answers `409`.
- `POST /api/assisted_selling/proposals/:id/reauthor` prices the old proposal's lines again as a new proposal and links it as the successor (`{ idempotencyKey, note? }`). A live old proposal is superseded; an ended one keeps its status. An accepted proposal answers `409 proposal_already_accepted`, and one that already has a successor answers `409 proposal_already_superseded`.

The buyer's prices, customer groups and assortment are always resolved on the server through `storeContextService.resolveForBuyer`. A body carrying `buyerContext`, `assortmentScope` or an author id answers `400`. If no `storeContextService` with `resolveForBuyer` is registered (the `ecommerce` module is not enabled), or it cannot resolve the store's assortment, authoring answers `503 assortment_scope_unavailable`. Cart refusals pass through with this module's messages: `422 proposal_empty` with `rejectedLines`, `423 cart_locked` with `checkoutSessionId`, and `409 cart_not_active` with the basket status.

Authoring emits `assisted_selling.proposal.published` and `assisted_selling.message.posted` (after `assisted_selling.participant.joined` when the rep was joined). Withdrawing emits `assisted_selling.proposal.withdrawn`, and re-authoring a live proposal emits `assisted_selling.proposal.superseded`. Withdraw and re-author write audit log entries.

API keys: authoring, withdraw, re-author, and the existing open, join, leave, assign and post routes act as the user the API key belongs to. An API key without a user now answers `403 forbidden`. Before this change, join and post by such a key answered `500`.
