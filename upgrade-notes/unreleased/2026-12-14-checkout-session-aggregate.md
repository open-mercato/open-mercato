---
pr: 12586
spec: 2026-03-19-checkout-simple-checkout
---

## Checkout session aggregate: tables, commands, events, ACL and encryption backfill (#12586)

Adds the checkout session storage and commands that the session-based checkout (Release 5, Phase B.1) builds on. No route uses them yet. Run `yarn db:migrate`.

### Database

- New tables `checkout_sessions` and `checkout_session_events` (`Migration20261214172825_checkout`). One live session per cart is enforced by the partial unique index `checkout_sessions_live_cart_unique`.
- `Migration20261214172900_checkout` adds the `checkout:checkout_session` encryption map (`email`, `phone`, `shipping_address`, `billing_address`) for every tenant that already has an active encryption map, so session PII is stored encrypted from the first write. Tenants without tenant data encryption are unaffected. Its `down()` is empty on purpose: it never removes maps that admins edited or tenant creation seeded.

### ACL

New features `checkout.sessions.view` (depends on `checkout.view`) and `checkout.sessions.manage` (depends on `checkout.sessions.view`). New tenants: `admin` gets both, `employee` gets `checkout.sessions.view`. Existing tenants: run `yarn mercato auth sync-role-acls`.

### Events

New declared events: `checkout.session.created`, `.stepChanged`, `.submitted`, `.completed`, `.failed`, `.cancelled`, `.expired`, `.approvalRequested`, `.approval_approved`, `.approval_rejected`; `checkout.payment.initiated`, `.succeeded`, `.failed`; `checkout.compensation.executed`, `.failed`; `checkout.cartTemplate.created`, `.updated`, `.deleted`, `.reordered`. Only `checkout.session.created` and `checkout.session.cancelled` are emitted so far. The `checkout.transaction.*` events are unchanged.

### Commands, DI and module metadata

- New commands `checkout.session.create`, `checkout.session.update` and `checkout.session.cancel` (not undoable). `checkout.session.create` answers `503 checkout_sessions_unavailable` until the cart module ships `cartService.getCheckoutView`.
- New DI key `checkoutSessionPrivacyHandler` behind the privacy data class `checkout.sessions` (export and erase).
- `checkout` declares `optionalRequires: ['customer_accounts']`; it still has no `requires`, so pay links keep working without the commerce modules.
