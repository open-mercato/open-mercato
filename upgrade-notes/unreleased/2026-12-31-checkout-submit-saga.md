---
pr: 15140
spec: 2026-03-19-checkout-simple-checkout
---

## Checkout submit saga up to order creation (#15140)

Checkout gains the first half of its submit (Release 5, Phase B, step CH4a): lock the cart, check the totals, reserve stock, create a draft sales order, commit the stock, register promotion usage and consume codes, and compensate every failure. The submit route arrives with CH5a and the payment step with CH4b, so no buyer can submit yet. A few changes are live as soon as this ships; they are listed first.

### Live on upgrade

- **Checkout needs `sales`.** `POST /api/checkout/sessions` and the `/api/checkout/sessions/current` routes now answer `503 checkout_sessions_unavailable` when the `sales` module is not enabled, or when its `salesDocumentLookupService` does not offer `findDocumentByCreationKey`. Before this change only a missing `cart` module gave that answer. Apps that run checkout without `sales` must enable `sales`.
- **Stale cart locks are released.** `POST /api/checkout/sessions` and `GET /api/checkout/sessions/current` release a cart lock left by an earlier checkout attempt that can never use it again (the holder session is open again, expired, canceled, failed after compensation, or on a newer attempt). The release uses the holder's own session and attempt, never touches a live attempt's lock, and records a `recovery` event on the holder session. A cart held by a live submit still answers `423 cart_locked`.
- **"Release unpaid reservations" keeps submit slot holds.** `POST /api/checkout/links/:id/release-reservations` (`checkout.link.releaseReservations`) no longer sets `active_reservation_count` to 0. It recounts it as the number of the link's sessions that hold a submit slot, and sets `is_locked` to whether any is left. Links without such sessions (every link until CH5a adds the submit route) behave exactly as before. The response shape is unchanged.

### Database

Run `yarn db:migrate` (migration `Migration20261231120401_checkout`). It is additive:

- New table `checkout_session_attempts`: one row per submit attempt (`session_id`, `attempt`, `idempotency_key`, `outcome`, `sales_order_id`, `sales_quote_id`, `terminal_result`), unique on `(tenant_id, session_id, attempt)` and on `(tenant_id, organization_id, session_id, idempotency_key)`. It holds no personal data and is not encrypted. It is classified in checkout's `privacy.ts` as an exempt table and exported by `data-exit.ts`.
- Rollback: the migration's `down()` drops the table.

### Notifications

New notification type `checkout.session.attentionRequired` (in-app and e-mail, severity `warning`). Staff with `checkout.sessions.view` receive it when a submit needs a person: a totals mismatch, stock lost before the commit, a failed compensation, an order confirmed during compensation, or a missing order status entry. No manual step: the type is added to `notification_types` on the first `GET /api/notifications/types` and by the notifications sync subscriber.

### Pay-link slots

While a submit holds one of a link's `maxCompletions` slots, the link's `active_reservation_count` counts it and `is_locked` is `true`, the same as for a Phase A pending payment. Staff edits of the link and its cart template stay refused until the slot is released. No session holds a slot before CH5a.

### Commands

Six new non-undoable commands, registered but not reachable through any route yet: `checkout.session.lock`, `checkout.session.reserveStock`, `checkout.session.createDocument`, `checkout.session.finalize`, `checkout.session.compensate` and `checkout.session.fail`. Each runs one step of the submit and writes an audit entry through the command bus.
