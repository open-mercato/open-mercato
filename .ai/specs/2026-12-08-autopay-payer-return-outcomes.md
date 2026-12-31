# Autopay payer-return outcomes: pending, unrecognized and address-less returns

**Status:** implemented (see Changelog)
**Module:** `gateway_autopay` (`packages/gateway-autopay`)
**Parent spec:** [`2026-09-10-autopay-hosted-pln-payment-sessions.md`](2026-09-10-autopay-hosted-pln-payment-sessions.md)

## TLDR

The Autopay return route (`GET /api/gateway_autopay/return`) used to send every
non-cancel status, including `unknown`, to the shop success page, and its
address-less fallback page told a still-pending payer "Payment status updated —
you can close this window". The route now decides per outcome: settled and
still-pending payers go to `successUrl` (documented as "the payer came back;
the shop reads the final status"), cancel-class statuses go to `cancelUrl`, an
unrecognized status is never redirected and gets a neutral "not confirmed yet"
page with a link back to the shop, and the address-less pages say what is
actually true (in progress / not completed / settled). No core, schema, API or
event change.

## Overview

Autopay's hosted flow returns the payer to the Partner's return address as
soon as authorization ends, with a signed query string and no status. The
return route verifies the signature per candidate tenant, reads the canonical
status through `paymentGatewayService.getPaymentStatus` (the
`transactionStatus` API) and then either redirects or renders a small
no-store HTML page. This spec only changes the last step: which redirect or
page each unified status gets.

## What the public Autopay documentation says

Only public sources are cited (developers.autopay.pl, autopay.gitbook.io/docs).

| Source | Statement |
|--------|-----------|
| [developers.autopay.pl/online/dokumentacja-v1-1](https://developers.autopay.pl/online/dokumentacja-v1-1) § "Przekierowanie do serwisu partnera" | The payer is redirected "Niezwłocznie po zakończeniu autoryzacji transakcji przez Klienta"; hash verification is "Obowiązkowa weryfikacja zgodności wyliczonego skrótu przez Serwis". |
| [gitbook: customer-redirect](https://autopay.gitbook.io/docs/bramka-platnosci-online/podstawowy-proces-platnosci/customer-redirect) | The redirect is an HTTPS GET carrying `ServiceID`, `OrderID` and `Hash`. No status field is sent. |
| [gitbook: transaction-status-and-itn](https://autopay.gitbook.io/docs/bramka-platnosci-online/podstawowy-proces-platnosci/transaction-status-and-itn) | "O wyniku płatności Serwis Partnera dowiaduje się z komunikatu ITN"; after a missed ITN, "po upływie ważności transakcji odpytaj o jej status" (`transactionStatus`). |

Consequences: a bank-transfer payer can legitimately arrive while
`transactionStatus` still answers `PENDING`, and the redirect itself is never
proof of payment. The docs give no recommendation for what to show a pending
payer; that is the Partner's decision.

## Problem Statement

1. `pickReturnTarget` (`lib/launch.ts`) mapped `unknown` to `successUrl`. An
   unrecognized provider status (for example the out-of-scope card
   pre-authorization states `ON_HOLD` / `CONFIRMED`) therefore landed on a page
   that may say "thank you for your payment".
2. With no stored shop address, every non-cancel status rendered the
   "Payment status updated — you can close this window and return to the shop"
   page, which is wrong for a pending payment, and a failed payment without a
   `cancelUrl` rendered the same success-flavoured page.
3. The meaning of `successUrl` for a still-pending payment was undocumented, so
   a shop with its own success page could not know it must read the status.

## Proposed Solution

### Outcome table

| Unified status | Stored address present | Result | Page copy key |
|----------------|------------------------|--------|---------------|
| `captured`, `authorized`, `partially_captured`, `refunded`, `partially_refunded` | `successUrl` | 302 to `successUrl` | — |
| `refunded` | none | 200 not-completed page | `gateway_autopay.return.notCompletedTitle` / `notCompleted` |
| `partially_refunded` | none | 200 not-confirmed page | `gateway_autopay.return.unconfirmedTitle` / `unconfirmed` |
| `captured`, `authorized`, `partially_captured` | none | 200 settled page | `gateway_autopay.return.doneTitle` / `done` |
| `pending` | `successUrl` | 302 to `successUrl` | — |
| `pending` | none | 200 in-progress page | `gateway_autopay.return.pendingTitle` / `pending` |
| `failed`, `cancelled`, `expired` | `cancelUrl` | 302 to `cancelUrl` | — |
| same | no `cancelUrl` | 200 not-completed page, link to `successUrl` when stored | `gateway_autopay.return.notCompletedTitle` / `notCompleted` |
| `unknown` | any | 200 not-confirmed page, link to `successUrl` when stored; never a redirect | `gateway_autopay.return.unconfirmedTitle` / `unconfirmed` |

The link label is `gateway_autopay.return.backToShop`. Addresses still come
only from the transaction's stored `returnTargets`, validated by `readHttpUrl`
(`http`/`https` only); an unsafe stored address yields a page, never a
redirect.

### `successUrl` semantics

`successUrl` means "the payer came back from Autopay": the payment is settled
**or still pending**. The shop reads the final status through the payment
sessions API. The built-in checkout success page
(`packages/checkout/.../pay/[slug]/success/[transactionId]`,
`TransactionStatusPage`) already does this: it polls
`/api/checkout/pay/:slug/status/:id` every 3 s, that API refreshes the gateway
status while pending, and the page shows "Payment processing" until the
provider confirms. The scheduled reconciliation from the parent spec settles
payments whose payer never comes back. This matches the common hosted-checkout
convention (a provider's "success" return address is reached when checkout
completes, not only when funds are confirmed).

### Why `unknown` is different

`unknown` is the adapter's answer for a status value outside the documented
base flow (`PENDING`/`SUCCESS`/`FAILURE`). The parent spec forbids guessing it
into a success state; sending the payer to a success page is such a guess. The
neutral page tells the payer to check the status in the shop and offers the
shop link so they can still get back.

## Architecture

- `lib/launch.ts`: `resolveReturnOutcome(status, targets): ReturnOutcome`
  replaces `pickReturnTarget`. `ReturnOutcome` is `{ kind: 'redirect', url }`
  or `{ kind: 'settled' | 'pending' | 'not_completed' | 'unconfirmed', shopUrl }`.
  `renderMessagePage(copy, link?)` renders an optional escaped
  `<a href>` paragraph.
- `lib/public-route.ts`: `messageResponse(copy, status, link?)` passes the
  link through; headers and CSP unchanged (`default-src 'none'` allows plain
  links).
- `api/return/route.ts`: `returnPageCopy(kind, t)` maps page kinds to i18n
  copy; the signature, candidate isolation, rate limit, key-outage (503) and
  error (400/500) paths are untouched.
- i18n: seven new `gateway_autopay.return.*` keys in `en`, `pl`, `de`, `es`,
  `ko`.

## Data Models

None. The stored `gatewayMetadata.returnTargets` shape is unchanged.

## API Contracts

`GET /api/gateway_autopay/return` keeps its status codes (200, 302, 400, 429,
500, 503). Only the conditions behind 200 and 302 change as in the outcome
table; the OpenAPI descriptions were updated accordingly.

## Migration & Backward Compatibility

- Behaviour change: an `unknown` canonical status no longer redirects to
  `successUrl`; a failed payment without a stored `cancelUrl` no longer renders
  the settled page. Both are corrections of misleading outcomes, not contract
  changes.
- `pickReturnTarget` was an export of a module-internal lib file
  (`packages/gateway-autopay/src/modules/gateway_autopay/lib/launch.ts`). It
  is not one of the contract surfaces listed in `BACKWARD_COMPATIBILITY.md`
  (no public import path, type, route, event, ACL feature or DI key), so it is
  replaced rather than deprecated.
- No database, API, event, ACL, DI or generated-file change.

## Risks & Impact Review

| Scenario | Severity | Affected area | Mitigation | Residual risk |
|----------|----------|---------------|------------|---------------|
| A shop with its own `successUrl` page assumes "paid" for a pending bank transfer | Medium | Merchant integrations outside the checkout module | `successUrl` semantics documented in the user guide and OpenAPI; the checkout module's page already handles pending | A custom page that ignores the documented semantics still mislabels pending payments; the scheduled reconciliation corrects the record, not that page |
| A payer on the unrecognized-status page follows the link to the success page | Low | Payer UX | The page states the status is not confirmed before offering the link; the page is the payer's choice, not an automatic redirect | None beyond the payer's own reading |
| Copy in `de`/`es`/`ko` is less idiomatic than `en`/`pl` | Low | Payer-facing text | Short, literal sentences; `yarn i18n:check-values` remains advisory | Native review welcome |

## Testing Strategy

| Area | Coverage |
|------|----------|
| Outcome resolver | `__tests__/launch.test.ts`: every unified status × {both addresses, none, missing `cancelUrl`}, unsafe stored address, escaped link rendering |
| Return route | `__tests__/routes.test.ts`: pending → 302 success; unknown → 200 page with link and no `Location`; pending/failed/captured without address → in-progress / not-completed / settled pages; existing signature, isolation, outage and throttling cases unchanged |
| Integration | `__integration__/TC-AUTOPAY-005.spec.ts`: credentials configured through the API with a host outside the documented Autopay hosts (status call fails before any network I/O, stored status wins, same mechanism as the vault-return spec); pending → 302 `successUrl`; `unified_status='unknown'` → 200 page with the EN title and the shop link; `failed` → 302 `cancelUrl`; a wrong signature still answers 400. Self-contained tenant/organization/transaction fixtures, cleaned up in `finally`. Runs in the generic `ephemeral-integration` lane and in `gateway-autopay-poller-integration`. |

## Out of scope

ITN handling, refund reconciliation, an `idempotencyKey` on session creation,
and a module-owned interstitial with auto-refresh for pending payers (rejected:
the checkout success page already is a live status page, and shops with custom
pages get the documented semantics instead).

## Final Compliance Report

- Tenant scope: unchanged; addresses and statuses still come only from the
  transaction resolved behind a valid signature.
- i18n: all payer-facing copy routes through `t()` with keys in five locales.
- Security headers / CSP: unchanged; the new link is HTML-escaped and limited
  to `http`/`https` addresses already validated at session creation.
- Backward compatibility: no contract surface touched (see Migration section).

## Changelog

### 2026-12-26

- #14395 distinguishes refunds from settlement on the fallback page. Stored return URLs retain their existing behavior.

### 2026-12-08

- Replaced `pickReturnTarget` with `resolveReturnOutcome`; `unknown` is never
  redirected, address-less returns render in-progress / not-completed /
  settled pages, and the pages can carry an escaped link back to the shop.
- Documented `successUrl` semantics (settled or still pending) in this spec,
  the OpenAPI descriptions and the user guide.
- Added unit coverage in `launch.test.ts` and `routes.test.ts`, and the
  Playwright spec `TC-AUTOPAY-005`.
