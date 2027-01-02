# Autopay Hosted PLN Payment Sessions

- **Status:** planned
- **Date:** 2026-09-10 (revised same day after reviewing the official Autopay Online v1.1 documentation: https://developers.autopay.pl/online/dokumentacja-v1-1)
- **Type:** OSS payment-provider foundation
- **Provider package:** `@open-mercato/gateway-autopay` (`gateway_autopay`)
- **Hub:** `payment_gateways`
- **Provider key:** `autopay`
- **Sandbox-only:** no production credentials exist yet; all worked examples in this
  spec use Autopay's own publicly documented test values (`ServiceID = 2`,
  shared key `2test2`, host `testpay.autopay.eu`).

## TLDR

Add a standalone Autopay provider package that creates PLN hosted-payment
sessions by building a locally signed redirect form (no outbound API call
required to start a session — unlike Stripe or Tpay), reads status back via
Autopay's `transactionStatus` API, and supports cancelling an unpaid session
and refunding a settled one. This spec follows `packages/gateway-stripe` for
package layout/registration and mirrors the phasing decision already used for
Tpay (`.ai/specs/2026-08-01-tpay-hosted-pln-payment-sessions.md`): session
creation and status/cancel/refund first, authoritative push notification
(ITN) handling as a separate follow-up spec.

All API contracts below (endpoints, hash field orders, response shapes) are
transcribed from the official documentation, not assumed. The one item still
flagged as a genuine open risk is the ITN response-contract mismatch with the
existing generic webhook route — see "Why ITN Is Out of Scope."

## Overview

Autopay Online v1.1 is a Polish hosted-redirect PSP. Unlike Stripe (SDK,
bearer API keys) or the planned Tpay adapter (OAuth token + REST), every
Autopay request/response is authenticated with a **plain hash, not HMAC**:

```
Hash = SHA256(field1 + "|" + field2 + ... + "|" + sharedKey)
```

Confirmed verbatim from the documentation, § "Bezpieczeństwo transakcji":

> "Jako funkcja skrótu wykorzystywany jest algorytm SHA256 lub SHA512 (metoda
> ustalana na etapie konfigurowania danego Serwisu Partnera w Systemie
> płatności online). Domyślna funkcja to SHA256."
>
> "Sklejane są wartości pól, bez nazw parametrów, a pomiędzy kolejnymi
> (niepustymi) wartościami wstawiany jest separator (w postaci znaku |)...
> W przypadku braku opcjonalnego parametru w komunikacie lub w przypadku
> pustej wartości parametru, nie należy używać separatora!"

I.e.: concatenate only the non-empty field values (in ascending order of
their documented "kolejność Hash" position) with `|`, append the shared key,
hash the result. Never insert a placeholder `|` for a missing optional field.
This is confirmed against three worked examples in the docs.

**Environments** (§ "Adresy środowisk"):

| | `host_bramki` |
| --- | --- |
| Test | `https://testpay.autopay.eu` |
| Production | `https://pay.autopay.eu` |

**Multi-tenant, self-service by design.** This package is a reusable Open
Mercato provider, not a bespoke integration for one merchant. Every tenant
that enables it registers their own Autopay Partner Service independently at
https://portal.autopay.eu/ and enters the resulting `ServiceID`, shared key,
and gateway URL through the standard Integrations credential form — the same
per-tenant, encrypted `IntegrationCredentials` flow every other gateway
package (Stripe included) already uses. Nothing in this package is
hardcoded to one merchant's account; the sandbox worked-example values exist
only to regression-test the hash math.

## Problem Statement

Open Mercato needs a typed, tenant-scoped Autopay adapter that:

- builds a correctly-signed hosted redirect session for PLN payments;
- reads transaction status back through Autopay's own status-query API,
  without depending on push notifications;
- supports cancelling a not-yet-paid session and refunding an already-settled
  one, using the real documented endpoints for each;
- stores tenant credentials (`ServiceID`, shared key) through the existing
  encrypted `IntegrationCredentials` store, never in code or plain config;
- maps Autopay's transaction lifecycle onto `UnifiedPaymentStatus` explicitly,
  never guessing an unknown status into a success state;
- does not attempt authoritative push-notification (ITN) handling in this
  first PR, because the existing generic
  `payment_gateways/api/webhook/[provider]/route.ts` handler always replies
  with a fixed async JSON body (`{ received: true, queued: true }`, HTTP 202)
  — see "Why ITN Is Out of Scope" below — whereas Autopay's ITN requires a
  synchronous, specifically-signed XML reply.

## Confirmed API Surface

All four endpoints below share the same `host_bramki` and the same plain
concatenated-hash scheme; they differ in HTTP method, required headers, and
field list.

| Capability | Method | Endpoint | Notes |
| --- | --- | --- | --- |
| Create session | Browser POST/redirect | `https://{host_bramki}/sciezka` (partner-specific path, issued at onboarding) | No merchant-initiated outbound HTTP call — the merchant builds and hands the browser a signed form. |
| Get status | `POST` (form-urlencoded) | `https://{host_bramki}/webapi/transactionStatus` | Requires header `BmHeader: pay-bm`. Can return multiple transactions for one `OrderID`. |
| Cancel (unpaid only) | `POST` (form-urlencoded) | `https://{host_bramki}/webapi/transactionCancel` | Requires header `BmHeader: pay-bm`. Only affects transactions still in `PENDING`. |
| Refund (settled) | `POST` (form-urlencoded) | `https://{host_bramki}/settlementapi/transactionRefund` | Requires the Partner Service to have a settlement balance ("saldo") enabled (`IS_REFUNDS_ENABLED`) — an account-level prerequisite, not a code gap. Full or partial. |

### Session creation — hash field order

Confirmed table, § "Lista parametrów rozpoczęcia transakcji" (fields this
package implements; the numbering has gaps because unlisted numbers belong to
cart/BLIK/recurring/preauth extensions that are out of scope for this spec —
per the hashing rule, an unpopulated field is simply skipped, never
represented by an empty placeholder):

| # | Field | Required | Notes |
| --- | --- | --- | --- |
| 1 | `ServiceID` | Yes | |
| 2 | `OrderID` | Yes | Must be unique per `ServiceID` for the life of the integration. |
| 3 | `Amount` | Yes | `0.00` format, `.` decimal separator, max 14 integer digits + 2 decimals. |
| 4 | `Description` | No | Prepended with Autopay's own transaction identifiers in the bank statement line. |
| 5 | `GatewayID` | No | Pre-selects a payment channel; full list via the separate `gatewayList` service (not needed for MVP — omit to show Autopay's own channel picker). |
| 6 | `Currency` | No | Defaults to PLN. This package only ever sends PLN. |
| 7 | `CustomerEmail` | **Yes** | Confirmed **required** in the official docs. |
| 19 | `ValidityTime` | No | Session validity; defaults to 6 days, capped at 31 days. Not sent by this package's MVP (default is acceptable). |
| 34 | `LinkValidityTime` | No | Not sent by this package's MVP. |
| n/a | `Hash` | Yes | Computed over all populated fields above, in ascending numeric order. |

Example worked in the docs (confirmed, reproduced verbatim as a unit-test
fixture): `Hash=SHA256("2|100|1.50|2test2")` for `ServiceID=2, OrderID=100,
Amount=1.50`.

### Return redirect — a *different*, shorter hash

When the payer is redirected back to the Partner's return URL, the query
string hash covers only `ServiceID|OrderID`, **not** `Amount` — confirmed by
the docs' own worked example: `Hash=SHA256("2|100|2test2")`. This is a
distinct formula from the initiation hash and must be verified independently
by the return-page handler; it is **not** proof of payment by itself (the
canonical status is read via `transactionStatus`, not trusted from the
redirect alone).

What the return page then does per canonical status is specified in
[`2026-12-08-autopay-payer-return-outcomes.md`](2026-12-08-autopay-payer-return-outcomes.md):
settled and still-pending payers are redirected to the stored `successUrl`
(the shop reads the final status), `failed`/`cancelled`/`expired` to the
stored `cancelUrl`, and an unrecognized status or a missing stored address
renders a neutral page with a link back to the shop instead of a redirect.

### `getStatus` — `transactionStatus`

- Request hash: `ServiceID|OrderID|sharedKey` (2 fields, same shape as the
  return-redirect hash — not the 3-field initiation hash).
- Required header: `BmHeader: pay-bm`.
- A single `OrderID` can have multiple underlying Autopay transactions (e.g.
  the payer retried with a different channel). The docs cap this at 50
  transactions per `OrderID`/`ServiceID` pair (HTTP 403 with
  `LIMIT_REQUESTED_TRANSACTIONS_WITH_THE_SAME_ORDER_ID_AND_SERVICE_ID_EXCEEDED`
  beyond that) and give an explicit interpretation table this adapter's
  `getStatus()` must follow:

| Condition | Meaning |
| --- | --- |
| Exactly one transaction with `paymentStatus=SUCCESS` | Paid |
| More than one with `paymentStatus=SUCCESS` | Overpaid (multiple successful attempts) — surface as `captured` plus a flagged anomaly, never silently pick one |
| A `PENDING` exists and no `SUCCESS` | Still pending |
| At least one transaction, only `FAILURE` values | Cancelled/failed |
| No transaction found, or another error | Not found — map to `unknown`, never assume success |

- Response hash covers all fields of all returned transactions, concatenated
  in the same per-transaction field order as ITN (see below), repeated once
  per transaction, still ending in the single shared key.

### `cancel` — `transactionCancel`

- Only cancels a transaction still in `PENDING` (not yet paid). Confirmed:
  "Dla wszystkich serwisów możliwe jest anulowanie rozpoczętej, ale
  nieopłaconej transakcji." A settled (`SUCCESS`) transaction cannot be
  cancelled through this endpoint — that is what `refund` is for.
- Request hash order: `ServiceID|MessageID|RemoteID|OrderID|sharedKey`
  (`MessageID` is a merchant-generated random 32-char idempotency token, not
  an Autopay-issued id; exactly one of `RemoteID`/`OrderID` is required, the
  other omitted from the hash per the empty-field-drop rule).
- Required header: `BmHeader: pay-bm`.
- Response: `CONFIRMED`/`NOTCONFIRMED` plus a `reason` code (e.g.
  `CANCELED_FULLY`).
- Maps to the adapter's `cancel()` — implementable for real, not a stub,
  but only meaningful pre-settlement (same shape as the P24 precedent
  documented in `.ai/specs/analysis/ANALYSIS-044-przelewy24-integration-feasibility.md`).

### `refund` — `transactionRefund`

- Full or partial refund of an **already-settled** transaction. Confirmed:
  "Dla serwisów posiadających saldo w Systemie, możliwe jest wykonanie
  operacji zwrotu do Klienta całości bądź części kwoty." This requires the
  Partner Service to have settlement balance / `IS_REFUNDS_ENABLED` turned on
  — an account-level prerequisite set during onboarding, independent of this
  package's code.
- Request hash order: `ServiceID|MessageID|RemoteID|Amount|Currency|sharedKey`
  (`Amount` omitted = full refund; `Currency` optional, defaults to PLN).
- Refund window: **12 months** from the transaction date; **6 months** for
  BLIK payments specifically. Past that window the request fails with
  `TRANSACTION_TOO_OLD_TO_REFUND`.
- **The synchronous HTTP response only confirms the request was accepted for
  processing — it is not the final settlement outcome.** The documentation is
  explicit: "System przyjmuje zlecenie i asynchronicznie przetwarza je w
  ciągu maksymalnie 30 minut, a w przypadku niepowodzenia informacja o
  operacjach zakończonych błędem jest wysyłana w raporcie następnego dnia
  roboczego" (or via an ISTN with `isRefund=true`, itself a push-notification
  mechanism deferred along with base ITN — see "Why ITN Is Out of Scope").
  This adapter's `refund()` therefore returns an acknowledgment that does
  **not** claim `refunded`: the unified status stays `captured` (the payment
  is unchanged), `refundedAmount` is `0`, and the pending refund is reported in
  `providerData.refundStatus: 'pending'`. A `pending` unified status would be
  wrong twice over: the payment is not pending, and the payment gateway service
  compares a completed operation's stored status with the unchanged payment
  status on replay, so it would answer 409 to a retry of the same operation.
  Nothing is claimed as settled until a supported reconciliation source
  confirms it. `getStatus` is not that
  source: `interpretAutopayTransactionStatus` maps payment attempts only and
  never reports a refund outcome. Reconciliation beyond the initial
  accepted-for-processing acknowledgement is out of scope for this spec's MVP
  and needs ISTN with `isRefund=true` (once ITN exists) or Autopay's
  next-business-day report.
- There is also a `transactionRefund/v3` (JSON, richer partial/marketplace
  support) — out of scope; the v1 form-urlencoded endpoint already covers
  full and partial refunds for a single-seller integration.

### `capture`

No generic authorize-then-capture endpoint exists for the base hosted-redirect
flow searched in this spec (confirmed by reviewing the full "Obsługa
transakcji i rozliczeń" section) — Autopay settles immediately on redirect
completion, the same model as Przelewy24. A capture-style hold-then-charge
flow exists only under the separate "Preautoryzacja kartowa" (card
pre-authorization) extension, which is explicitly out of scope for this spec.
`capture()` returns an explicit unsupported-capability error; it never
simulates success.

## Why ITN Is Out of Scope

Confirmed, § "Powiadomienia natychmiastowe (ITN)": Autopay POSTs a
Base64-encoded XML to the Partner's configured notification URL and expects,
**in the same synchronous HTTP session**, an HTTP 200 with an **unencoded**
XML body:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<confirmationList>
  <serviceID>ServiceID</serviceID>
  <transactionsConfirmations>
    <transactionConfirmed>
      <orderID>OrderID</orderID>
      <confirmation>CONFIRMED</confirmation>
    </transactionConfirmed>
  </transactionsConfirmations>
  <hash>Hash</hash>
</confirmationList>
```

The existing `packages/core/src/modules/payment_gateways/api/webhook/[provider]/route.ts`
route always replies with a fixed async JSON body
(`{ received: true, queued: true }`, HTTP 202) and enqueues verification to a
worker — it cannot return a provider-specific, synchronously-computed XML
body. Building ITN support therefore needs either a provider-specific route
or a contract extension to the generic one; that is real design work,
deferred to a follow-up spec, exactly mirroring the split already made for
Tpay (`.ai/specs/2026-08-01-tpay-hosted-pln-payment-sessions.md`, "Out of
Scope: Authoritative notifications").

This does **not** block a usable MVP: `getStatus()` (`transactionStatus`) is
a real, confirmed, pollable API — the payer-return page and the scheduled
reconciliation below call it directly without needing push notifications.

## Scheduled Status Reconciliation

Without ITN, a payment whose payer never reaches the return page (closed
tab, bank transfer that settles later, failed return request) would stay
`pending` forever. The package therefore schedules the generic
payment-gateway status poller for its own transactions.

**Schedule** (registered from `setup.seedDefaults` and
`setup.onOrganizationCreated`, soft dependency on `schedulerService`):

| Field | Value |
| --- | --- |
| `id` | Deterministic UUID derived from `gateway_autopay:status-poller:<tenantId>:<organizationId>` (`lib/status-poller-schedule.ts`), so repeated setup updates one row. |
| `scopeType` / scope | `organization`, the setup-provided tenant and organization. |
| `scheduleType` / `scheduleValue` | `interval` / `5m`, UTC. |
| `targetQueue` | `gateway-autopay-status-poller` (this module's queue). |
| `targetPayload` | `{ limit: 100 }` only. |
| `sourceType` / `sourceModule` | `module` / `gateway_autopay`. |
| `isEnabled` | Not passed. The scheduler creates the row enabled and keeps the stored value on later setup runs, so an operator pause survives `mercato seed:defaults`. An organization without pending Autopay transactions costs one scoped DB query per run and no provider call. |

**Worker** (`workers/status-poller.ts`, id `gateway_autopay:status-poller`,
concurrency 1): reads the trusted `payload.scope.{tenantId,organizationId}`
the scheduler injects, fixes `providerKey: 'autopay'`, caps `limit` at 100
and delegates to the core
`payment_gateways/workers/status-poller` handler. That handler lists
transactions in `pending`, `authorized` or `partially_captured`, oldest
`lastPolledAt` first, and runs the canonical
`paymentGatewayService.getPaymentStatus` for each, so a poll-driven
transition emits the same events as a return-page transition. A job without
a trusted scope is skipped with a warning.

**Why not the shared `payment-gateways-status-poller` queue.** The
scheduler (`packages/scheduler/.../safeQueueTargets.ts`) dispatches a
module-authored schedule only onto a queue whose workers belong to
`sourceModule`, and it strips `scope`, `tenantId` and `organizationId` from
the stored `targetPayload` before dispatch. A `gateway_autopay` schedule on
the core queue would never fire, and a `scope.providerKey` in the payload
would never reach the worker. Owning the queue and fixing the provider key in
the worker satisfies both guards without touching core or the scheduler.

**Bounds inherited from the core worker:** batch 100 oldest-first,
per-transaction error isolation with an integration-log entry, the next run
retries whatever is still non-terminal. No provider-specific backoff,
dead-letter queue or second status worker is added.

## Proposed Solution

Create `packages/gateway-autopay` with module ID `gateway_autopay` and
provider key `autopay`, scaffolded from `packages/gateway-stripe`'s package
layout but without a vendor SDK (Autopay has none; requests are hand-built
`fetch`/form-post calls).

| Decision | Rationale |
| --- | --- |
| Hosted redirect only, PLN only | Matches the only sandbox-verified flow; EUR/GBP/USD are documented as available but need separate per-service configuration and verification. |
| No outbound HTTP call to create a session | Confirmed: session creation is a locally-built signed form/URL, not a `POST /register` call. |
| Plain concatenated hash, not HMAC | Confirmed by the documentation's own text and worked examples. |
| `getStatus`, `cancel`, `refund` implemented for real (not stubs) | All three have confirmed, documented endpoints. |
| `capture()` returns an explicit unsupported-capability error | Confirmed: no capture endpoint exists outside the out-of-scope card-preauthorization extension. |
| `refund()` acknowledges without claiming a refund (payment stays `captured`, `refundedAmount` 0, `providerData.refundStatus: 'pending'`) | Confirmed: Autopay processes refunds asynchronously (up to ~30 minutes) and reports failures the next business day or via ISTN. |
| ITN/push-notification handling deferred to a follow-up spec | The generic webhook route cannot return Autopay's required synchronous, signed `confirmationList` XML body. `getStatus()` covers the MVP without it. |
| Standard integration package wiring | Credentials, ACL, health, CLI, presets, and descriptors match the established Stripe/Tpay reference pattern. |

## Architecture

```text
existing payment session route/service
  -> gateway_autopay GatewayAdapter.createSession
  -> build the signed form locally (no outbound call)
  -> store provider session ID (OrderID), the signed form, a launch token and
     the shop success/cancel addresses in gatewayMetadata
  -> redirectUrl = {shop origin}/api/gateway_autopay/launch?o=OrderID&t=token
  -> existing redirect renderer sends the payer to the launch route
  -> launch route verifies the token and renders an auto-submitting POST form
     to the Autopay gateway (no payer data in any URL)
  -> payer completes payment at testpay.autopay.eu
  -> Autopay sends the payer to the Partner Service return address
     {shop origin}/api/gateway_autopay/return?ServiceID&OrderID&Hash
  -> return route verifies the return hash with the candidate's own tenant
     credentials, then calls getPaymentStatus (canonical status) and redirects
     to the stored success or cancel address
  -> gateway_autopay GatewayAdapter.getStatus
       -> POST {host}/webapi/transactionStatus (BmHeader: pay-bm)
  -> canonical payment status transition/event

separately, on demand:
  -> gateway_autopay GatewayAdapter.cancel   -> POST {host}/webapi/transactionCancel   (PENDING only)
  -> gateway_autopay GatewayAdapter.refund   -> POST {host}/settlementapi/transactionRefund (SUCCESS only, needs balance enabled)
```

Package responsibilities:

| Component | Responsibility |
| --- | --- |
| `integration.ts` | Credential fields (`serviceId`, `sharedKey`, `hashAlgorithm`), integration metadata. |
| `di.ts` | Adapter and health registrations. |
| `lib/adapters/v1.ts` | `createSession`, `getStatus`, `cancel`, `refund`, explicit unsupported-operation for `capture`, status mapping. |
| `lib/hash.ts` | Field concatenation + hash computation (SHA256 default, SHA512 configurable), written against the hashing rule and worked examples in the official docs. |
| `lib/autopay-client.ts` | Builds the signed POST form (no URL carries payer data); calls `transactionStatus`/`transactionCancel`/`transactionRefund`; sandbox vs. production base URL switch (the actual per-partner redirect *path* is issued at onboarding and must never be hardcoded or guessed — only the `host_bramki` origin is fixed/documented). |
| `api/launch/route.ts` | Public GET. Resolves the transaction by OrderID, requires the unguessable launch token, refuses non-pending or expired payments and non-Autopay gateway hosts, and renders the auto-submitting POST form. |
| `api/return/route.ts` | Public GET. Verifies the return hash per candidate tenant (fail closed unless exactly one verifies), reads the canonical status through the payment gateway service and redirects to the stored success or cancel address — never to an address taken from the request. |
| `lib/launch.ts`, `lib/public-route.ts`, `lib/return-bridge.ts` | Token, return-target, HTML and signature helpers shared by the two routes. |
| `lib/error-reporting.ts` | Stable `gateway_autopay.*` codes for the shared telemetry runtime. |
| `lib/status-map.ts` | Explicit provider status → unified status map, including the multi-transaction interpretation table above. |
| `health.ts` | Credential presence/format checks. A live check can safely call `transactionStatus` with a known-absent `OrderID` and expect a "not found" response, without creating any real transaction. |

The package registers two unauthenticated routes (launch and return) and reads
`GatewayTransaction` for them, because the payer's browser is the caller and
tenant scope can only come from the stored transaction. It does not register a
queue worker or include app/storefront code. The launch route needs its own
`Content-Security-Policy` (`form-action https:`) because the global app policy
sets `form-action 'self'`; that exception is declared at the Next.js config
layer for `/api/gateway_autopay/launch` in `apps/mercato/next.config.ts` and
its create-app template mirror.

## Data Models

No schema change is required (same as the Tpay spec).

| Existing field | Use |
| --- | --- |
| `GatewayTransaction.paymentId` | Sent as Autopay `OrderID`. |
| `GatewayTransaction.providerSessionId` | Stores the Autopay `OrderID` (Autopay's own transaction id, `remoteID`, is only issued once the payer picks a channel and is captured from the first `getStatus`/ITN response — stored in `gatewayMetadata` once known). |
| `GatewayTransaction.amount` / `currencyCode` | Authoritative expected PLN amount. |
| `GatewayTransaction.redirectUrl` | Stores the launch URL (`/api/gateway_autopay/launch?o=OrderID&t=token`), which carries no payer data. |
| `GatewayTransaction.gatewayMetadata` | Stores the signed form (`formPost`), the launch grant (`launch`: token and 30-minute expiry), the shop addresses (`returnTargets`) and bounded provider status details, including `remoteID` once known. Encrypted at rest by the payment_gateways encryption map. |

Existing integration credential services encrypt `sharedKey` as a secret
field. `serviceId` is not secret but is tenant-specific. No payer data, raw
response, or credential value is added to metadata or logs.

## API Contracts

No new public route is added. The stable session/status API and
`GatewayAdapter` contracts are reused.

### `createSession`

- Input: existing `CreateSessionInput`, PLN only, tenant/organization scope
  and encrypted credentials supplied by the canonical service.
- No provider HTTP request. Output is a locally-signed form built from the
  confirmed field table above.
- Output: existing `CreateSessionResult` with `sessionId` = generated
  `OrderID`, `pending` status, `redirectUrl` = the launch URL on the shop's own
  origin (taken from `successUrl`; a relative path when none is supplied), and
  `providerData` holding `formPost`, `launch` and `returnTargets`.
- `requiresPayerFields: ['email']` is declared on the descriptor so checkout
  never publishes a link whose sessions Autopay cannot start.

### `getStatus`

- Calls `transactionStatus` as documented above; applies the multi-transaction
  interpretation table; returns the existing `GatewayPaymentStatus` shape.

### `cancel`

- Calls `transactionCancel`; only valid pre-settlement. Returns the existing
  `CancelResult` shape; if the transaction has already settled, surfaces an
  explicit "already settled, use refund" error rather than a false success.

### `refund`

- Calls `transactionRefund`; returns the existing `RefundResult` shape with
  `status: 'captured'` (the payment is unchanged), `refundedAmount: 0` and
  `providerData.refundStatus: 'pending'` to reflect Autopay's asynchronous
  processing, and documents in `providerData` that the adapter cannot confirm
  the final outcome: `getStatus` does not report refunds, so confirmation needs
  the (deferred) ITN/ISTN capability or Autopay's next-business-day report.
- Because `providerData.refundStatus` is `'pending'`, the payment gateway
  service keeps the reserved refund slice counted against the transaction's
  captured refund ceiling instead of settling it back to `0`: later refund
  requests cannot exceed the remaining captured amount, omitted-amount follow-up
  refunds only request the unreserved remainder, and only a provider call
  failure releases the reservation.

### `capture`

- Returns an explicit unsupported-capability error; never simulates success.

## Internationalization

All provider labels, credential help, validation errors, health messages,
and visible status text use `gateway_autopay` locale keys. English and
Polish catalogs ship together at minimum (this provider is Poland-specific)
and pass sync/usage checks. Internal-only errors use `[internal]`.

## UI/UX

Reuse the existing integration credential form and hosted redirect renderer.
No new UI primitive or provider-specific payment form is added.

The implementation PR requires manual payment-path QA in the sandbox because
it adds a payer-visible redirect.

## Edge Cases & Failure Scenarios

| Scenario | Required behavior |
| --- | --- |
| Non-PLN session | Reject before building the signed form. |
| `CustomerEmail` missing | Reject before building the signed form — confirmed required by Autopay, not optional. |
| More than one `SUCCESS` transaction for one `OrderID` | Surface as `captured` plus a flagged anomaly for operator review; never silently pick the first/last one. |
| `getStatus` queried for an `OrderID` with >50 underlying transactions | Map Autopay's `LIMIT_REQUESTED_TRANSACTIONS_WITH_THE_SAME_ORDER_ID_AND_SERVICE_ID_EXCEEDED` (HTTP 403) to `unknown` with a bounded log, never to a guessed status. |
| `cancel` requested on an already-settled transaction | Explicit "already settled, use refund" error; no fake state transition. |
| `refund` requested past the 12-month (6-month for BLIK) window | Propagate `TRANSACTION_TOO_OLD_TO_REFUND` as a typed, user-facing error. |
| `refund` requested but the Partner Service has no settlement balance enabled | Propagate the provider's rejection; document as an onboarding/account prerequisite, not a bug. |
| `capture`/refund-of-refunded/double-refund-over-total requested | Return explicit unsupported/typed-error behavior; no fake state transition. |
| Unknown ITN-shaped `paymentStatus` value (e.g. from the out-of-scope preauth extension: `ON_HOLD`, `CONFIRMED`) | Map to `unknown`, log bounded status, never guess `captured`. Base-flow values are only `PENDING`/`SUCCESS`/`FAILURE`. |
| Payer never returns | Transaction remains `pending`; resolved by a `getStatus` poll (background reconciliation is a reasonable fast-follow, not required for this spec's MVP). |
| Shared key or hash string logged | Must never happen; enforced by code review and a redaction test, mirroring the Stripe/Tpay precedent. |

## Rollout and Operations

1. Land the provider package disabled by default.
2. Use the docs' worked-example values (`ServiceID=2`, shared key `2test2`)
   for local/CI verification of the hash math only — they reproduce the
   documented hash examples and are not a substitute for credentials issued
   to a registered Partner Service.
3. Real sandbox credentials, once available from **the tenant's own**
   registration at https://portal.autopay.eu/, are required to complete an
   actual end-to-end hosted payment test for that tenant, and to obtain their
   partner-specific redirect path and confirm settlement-balance/refund
   availability. This is a per-tenant, self-service prerequisite — not
   something the Open Mercato project or this package's maintainer does on
   any merchant's behalf — and is outside this spec's scope for the same
   reason no Open Mercato package ships another provider's live credentials.

Rollback disables new Autopay sessions; no migration rollback is required.

## Testing Strategy and Acceptance Criteria

| Surface | Required coverage |
| --- | --- |
| Wiring | Package discovery, adapter/integration/health, locales. |
| Hash | Unit tests reproducing all of Autopay's own worked-example hashes verbatim: initiation (`2\|100\|1.50\|2test2`), return redirect (`2\|100\|2test2`), ITN (`1\|11\|91\|11.11\|PLN\|1\|20010101111111\|SUCCESS\|AUTHORIZED\|1test1`) — regression guard against silently switching to HMAC, reordering fields, or leaving a placeholder separator for an absent optional field. |
| Session | PLN success, non-PLN rejection, missing-`CustomerEmail` rejection, amount formatting, correct ascending field order, no secret-key leakage into logs or metadata. |
| Status | Mocked `transactionStatus` responses covering every row of the multi-transaction interpretation table (single success, multiple success, pending-only, failure-only, not-found, >50-transaction limit). |
| Cancel | Mocked `transactionCancel`: success on `PENDING`, explicit rejection on an already-settled transaction. |
| Refund | Mocked `transactionRefund`: full refund, partial refund, `TRANSACTION_TOO_OLD_TO_REFUND`, missing-balance rejection — asserting the adapter acknowledges without claiming a refund (payment `captured`, `refundedAmount` 0, `refundStatus: 'pending'`), and — through the real payment gateway service — that pending refunds remain counted against the captured refund ceiling (rejecting subsequent refunds that exceed the remaining captured amount and capping omitted-amount follow-up refunds to the remainder), a replay of the same operation returns the recorded acknowledgment without a second provider call, and a failed provider call releases the reservation. |
| Tenant scope | Two tenants use independent encrypted credentials. Through the real payment gateway service: a tenant cannot act on another tenant's payment, each tenant's requests are signed with its own Service ID and shared key, and a response signed with another tenant's key is rejected. The return route verifies the signature per candidate and fails closed on zero or several matches. |
| Launch and return routes | Token validity, expiry, non-pending refusal, gateway-host allowlist, HTML escaping, no-store headers, rate limiting, redirect targets taken only from stored data, and the launch CSP kept identical in the app and template `next.config.ts`. |
| Scheduled reconciliation (Playwright, `__integration__/TC-AUTOPAY-001..004`) | Against the running app with API-created tenant/organization fixtures, removed in `finally`, no seeded data. TC-AUTOPAY-001: the organization-created hook registers exactly one schedule per organization (`sourceModule: 'gateway_autopay'`, `targetQueue: 'gateway-autopay-status-poller'`, `targetPayload: { limit: 100 }`, interval `5m`, no acting-user stamp) and `mercato seed:defaults --module gateway_autopay` updates that row while keeping an operator-disabled schedule disabled. TC-AUTOPAY-002: one tick of the real local scheduler passes the module-authored dispatch guard and enqueues the trusted `payload.scope.{tenantId, organizationId}`; the worker polls only the `autopay` transaction, with a request signed by the tenant's key, and leaves a non-terminal mock-provider transaction in the same organization untouched. TC-AUTOPAY-003: a signed `SUCCESS` answer drives a pending payment to `captured` with exactly one poller transition log entry, and a terminal payment is not polled again. TC-AUTOPAY-004: HTTP 500 and a foreign-key-signed answer each leave the payment `pending` with a `payment_gateways.status_poll_failed` integration log entry, the next run retries, and a correctly signed answer then captures it. Autopay HTTP is answered by an in-process `fetch` stub with signed XML fixtures (`__tests__/support/autopay-xml.ts`); the Autopay client accepts only the two documented hosts, so TC-002..004 run only where the poller worker is drained in the Playwright process (`AUTO_SPAWN_WORKERS=false`, local queue strategy, no `OM_TEST_APP_ROOT`) and skip with that reason elsewhere. The `gateway-autopay-poller-integration` job in `.github/workflows/ci.yml` is that lane: it runs the four specs against the ephemeral app with `AUTO_SPAWN_WORKERS=false` and `OM_INTEGRATION_IN_PROCESS_WORKERS_REQUIRED=1` (under which the gate fails instead of skipping) and re-checks the Playwright report for all four. Residual risk: the sharded `ephemeral-integration` job (managed worker processes) and the standalone snapshot lane still skip TC-002..004, so a regression that only appears when the worker runs in the app's own worker process remains manual-only. |
| Integration E2E | Blocked on real sandbox credentials from Autopay partner onboarding (known, pre-existing, non-automatable blocker) — needed for the actual redirect path and a live `transactionStatus` round trip. |

Acceptance for this spec's scope: all hash unit tests pass against the
documented worked examples; `createSession` builds a correctly-signed
redirect for a PLN amount without any outbound HTTP call; `getStatus`,
`cancel`, and `refund` are implemented against mocked HTTP responses covering
every documented outcome; `capture` fails closed with an explicit
unsupported-capability error. Full end-to-end sandbox payment acceptance is
deferred until real sandbox credentials exist.

## Out of Scope and Follow-up Specifications

- Authoritative ITN/ISTN push-notification handling — needs its own spec once
  a synchronous-custom-response mechanism is designed for the generic
  `payment_gateways` webhook route (or a provider-specific route is
  justified). Mirrors the Tpay spec's split of session creation vs.
  notification settlement. Also needed to get final (non-`pending`)
  confirmation of an async refund without polling.
- `transactionRefund/v3` (JSON, marketplace/partial-product-level refunds).
- Card pre-authorization (`Preautoryzacja kartowa`), BLIK 0 OneClick, Google
  Pay widget, WhiteLabel channel pre-selection, recurring/automatic payments,
  "Przedtransakcja" background-initiated sessions, transfers to the Polish
  tax office — all documented Autopay features, all genuinely out of scope
  for this hosted-redirect foundation.
- EUR/GBP/USD currencies.
- Production credentials and rollout — explicitly out of scope per project
  decision; requires manual Autopay partner onboarding.
- Refund-outcome reconciliation: the scheduled poller reads payment status
  only; `transactionStatus` never reports refund results.

## Risks & Impact Review

### ITN response-contract mismatch

- **Scenario:** A future PR wires up ITN against the generic webhook route
  without addressing the synchronous-custom-XML-response requirement; Autopay
  retries indefinitely because it never receives a valid `confirmationList`.
- **Severity:** High
- **Affected area:** Any future notification-based capability.
- **Mitigation:** Explicitly deferred in this spec; flagged as needing its
  own design (provider-specific route or generic contract extension) before
  any code is written against it.
- **Residual risk:** None for this spec's scope, since it does not implement
  ITN at all.

### Session initiation POST is unverified against a live Autopay sandbox

- **Scenario:** Autopay's documentation demonstrates initiation as a form POST
  to the partner-specific gateway URL. The payer's browser now performs exactly
  that POST from the launch page, so `CustomerEmail` and `Hash` never appear
  in a URL, browser history or `Referer` header. What no one has been able to
  verify is how a real partner-specific gateway behaves for this POST (accepted
  fields, redirect chain, and whether the page tolerates an auto-submitted
  form), because no live Autopay Partner Service is available to this
  contribution.
- **Severity:** High (correctness) until verified; the privacy exposure of the
  previous GET redirect is removed.
- **Affected area:** The provider's entire session-creation flow.
- **Mitigation:** The launch route only renders a POST to a documented Autopay
  host, refuses expired tokens and non-pending payments, and sends a strict
  per-route `Content-Security-Policy`. The app-wide `form-action 'self'` would
  otherwise block the POST, so the exception is declared for this one route.
  Payer return is handled by the return route, which verifies the return hash
  and reads the canonical status instead of trusting the redirect.
- **Residual risk:** High until one live sandbox session confirms the POST,
  the redirect chain and the return flow end to end. This provider should not
  be enabled for any real tenant before that happens.

### Return address must be configured on the Partner Service

- **Scenario:** Autopay returns the payer to the address configured on the
  Partner Service, not to a per-session address, so a merchant who does not set
  it to `/api/gateway_autopay/return` sends payers somewhere the shop cannot
  route back to its own success or cancel page.
- **Severity:** Medium
- **Affected area:** Payer return and status refresh.
- **Mitigation:** The user guide documents the setting; the payment status is
  also refreshed by any later status poll.
- **Residual risk:** Low once documented and configured.

### Async refund has no confirmed final state without polling or ITN

- **Scenario:** A refund is accepted synchronously (reported as pending) but fails
  during Autopay's asynchronous processing; without ITN or a polling job, the
  merchant never learns about the failure except via the next business day's
  report.
- **Severity:** Medium
- **Affected area:** Finance reconciliation.
- **Mitigation:** `refund()` deliberately reports the refund as pending in
  `providerData.refundStatus` and leaves the payment `captured`, so calling
  code cannot mistake acceptance for settlement. Final refund
  reconciliation is outside this adapter (`getStatus` does not report refund
  outcomes); it needs ISTN once ITN is built, or the next-business-day report.
- **Residual risk:** Acceptable for a sandbox-scoped MVP; must be resolved
  before any production rollout.

### Overpaid orders from duplicate successful transactions

- **Scenario:** A payer retries a payment after switching channels, and two
  transactions under the same `OrderID` both reach `SUCCESS`.
- **Severity:** Medium
- **Affected area:** Order/payment reconciliation.
- **Mitigation:** `getStatus()`'s interpretation table explicitly surfaces
  this as an anomaly rather than silently returning the first match.
- **Residual risk:** Low — documented Autopay behavior, not a code defect.

### Cross-tenant credentials

- **Scenario:** A session or status/cancel/refund call resolves another
  tenant's credentials.
- **Severity:** Critical
- **Affected area:** Payment data and provider account.
- **Mitigation:** Existing scoped gateway service, encrypted tenant
  credentials, two-tenant tests — same pattern as Stripe/Tpay.
- **Residual risk:** Misconfigured tenants may intentionally share
  credentials; local transaction reads remain scoped.

## Migration & Backward Compatibility

- New workspace package, provider key, integration, and registrations are
  additive and disabled by default.
- Existing adapter signatures, routes, events, DI keys, database schema, and
  UI contracts remain unchanged.
- No schema migration, backfill, or tenant action is required.

## Implementation Plan

1. Scaffold the package from `gateway-stripe`'s layout (without the SDK
   dependency) and register integration, DI, health, and locales.
2. Implement `lib/hash.ts` with unit tests reproducing all three documented
   worked examples (initiation, return redirect, ITN) verbatim.
3. Implement `createSession` for the confirmed field set (`ServiceID`,
   `OrderID`, `Amount`, `Description`, `GatewayID`, `Currency`,
   `CustomerEmail`).
4. Implement `lib/autopay-client.ts` for `transactionStatus`,
   `transactionCancel`, `transactionRefund`, including the `BmHeader`
   header and the multi-transaction interpretation table.
5. Implement `getStatus`, `cancel`, `refund` against mocked HTTP responses
   covering every documented outcome (see Testing Strategy).
6. Implement `capture` as an explicit unsupported-capability error.
7. Add unit/integration coverage; sandbox end-to-end payment test is blocked
   on real Autopay partner sandbox credentials.
8. Run `yarn generate`, affected package tests/builds, and all configured
   validation commands.

## Final Compliance Report — 2026-09-10

### AGENTS.md Files Reviewed

- `AGENTS.md`
- `.ai/specs/AGENTS.md`
- `packages/core/AGENTS.md`
- `packages/shared/AGENTS.md`

### Compliance Matrix

| Rule | Status | Notes |
| --- | --- | --- |
| One independently deployable capability | Compliant | Hosted PLN session/status/cancel/refund provider foundation only; ITN explicitly deferred. |
| Provider package boundary | Compliant | Standalone workspace package; no core entity import or app code. |
| Tenant/credential safety | Compliant | Canonical scoped service and encrypted integration credentials (design-level; not yet implemented). |
| Existing contracts | Compliant | Stable adapter/session/status/UI contracts are reused additively. |
| No invented endpoints/behavior | Compliant | Every endpoint, hash field order, and status value above is transcribed from the official documentation, with verbatim quotes for the load-bearing claims. |

### Non-Compliant Items

None identified.

### Verdict

Ready for implementation. The one remaining architectural question (how ITN
would eventually plug into the generic webhook route) is explicitly deferred
to a follow-up spec and does not block this spec's MVP scope.

## Changelog

### 2026-12-08

- Payer-return outcomes split out into
  [`2026-12-08-autopay-payer-return-outcomes.md`](2026-12-08-autopay-payer-return-outcomes.md):
  `unknown` is no longer redirected to `successUrl`, address-less returns get
  honest in-progress / not-completed / settled pages, and `successUrl`
  semantics (settled or still pending) are documented.

### 2026-11-18

- Review follow-up: added the `gateway-autopay-poller-integration` CI job
  so TC-AUTOPAY-002..004 run in a required lane with in-process queue
  workers instead of skipping everywhere; the in-spec gate now fails rather
  than skips under `OM_INTEGRATION_IN_PROCESS_WORKERS_REQUIRED`, and the job
  re-checks the Playwright report for the four specs. Recorded the residual
  manual-only risk in the Testing Strategy table.

### 2026-11-17

- Added Playwright integration coverage for the scheduled status
  reconciliation (`__integration__/TC-AUTOPAY-001..004`), the follow-up the
  review of the reconciliation PR asked for: schedule registration and
  `seed:defaults` idempotency per organization, dispatch through the real
  local scheduler with the trusted scope on the module-owned queue, a settled
  payment reaching `captured` with one transition entry, and provider-error
  isolation with retry on the next run. Autopay HTTP is stubbed in-process
  with signed XML, so the dispatch, capture and retry specs run where the
  poller worker is drained in the Playwright process and skip with a reason
  elsewhere. Documented in the Testing Strategy table.

### 2026-11-12

- Added scheduled status reconciliation: a 5-minute organization-scoped
  schedule on the module's own `gateway-autopay-status-poller` queue and a
  thin worker that narrows the generic payment-gateway status poller to
  `providerKey: 'autopay'`. Registered from `seedDefaults` and
  `onOrganizationCreated`; skipped with a warning when the scheduler module
  is absent, and a registration failure is reported without failing tenant
  setup. Documented why the shared core queue cannot be targeted by a
  provider-authored schedule.
- Review follow-up: the registration no longer passes `isEnabled`, so a
  schedule an operator disabled stays disabled when setup runs again.

### 2026-11-04

- Removed every reference to a third-party sandbox project from this spec and
  from `lib/preset.ts`. The official Autopay Online v1.1
  documentation is the only source this package and spec cite for Autopay
  behaviour; the worked-example values are described as reproducing the
  documented hash examples, not as a verified sandbox finding.

### 2026-10-29

- Replaced the GET redirect (payer email and signature in the URL) with a
  provider-local launch route that renders an auto-submitting POST form, guarded
  by an unguessable per-session token that expires after 30 minutes and works
  only while the payment is pending. Declared the route's CSP exception at the
  Next.js config layer (app and template).
- Added the return route: verifies the return hash per candidate tenant, reads
  the canonical status through the payment gateway service and redirects to the
  shop success or cancel address stored at session creation.
- Declared `requiresPayerFields: ['email']` on the descriptor.
- Changed the refund acknowledgment to keep the payment `captured` with
  `providerData.refundStatus: 'pending'`, so a replay of the same operation is
  accepted by the service instead of answering 409.
- Localized the health-check messages and routed setup, health, CLI, launch and
  return failures through the shared telemetry runtime.
- Corrected the refund guidance: `getStatus` never reports refund outcomes.
- Added service-boundary tests (real payment gateway service, real adapter,
  mocked HTTP) covering session creation, signed failures and retries,
  cancellation reconciliation, refund replay and two-tenant isolation.

### 2026-09-11

- Clarified the multi-tenant, self-service delivery model: this package is
  built for reuse by any Open Mercato partner/merchant, each of whom
  registers their own Autopay Partner Service independently at
  https://portal.autopay.eu/ and enters their own credentials through the
  standard Integrations UI. Updated the Overview and Rollout and Operations
  sections accordingly, and pointed the credential field help text
  (`packages/gateway-autopay/.../integration.ts`, i18n) at the registration
  portal so merchants self-serve without needing project-level guidance.

### 2026-09-10 (revision)

- Reviewed the full official Autopay Online v1.1 documentation
  (https://developers.autopay.pl/online/dokumentacja-v1-1) and resolved all
  four previously-open verification items:
  - Confirmed `transactionStatus` exists — the earlier "no confirmed
    status-query endpoint" blocker is resolved; the phasing decision
    (session + status now, ITN later) is now known-viable end to end.
  - Confirmed `transactionCancel` (pre-settlement only) and
    `transactionRefund` (post-settlement, async, balance-gated) — `cancel`
    and `refund` are now implemented for real rather than left as stubs.
  - Confirmed the full session-initiation hash field table, including that
    `CustomerEmail` is required (correcting the prior draft's assumption).
  - Confirmed the base-flow ITN/status enum is only `PENDING`/`SUCCESS`/
    `FAILURE`; `ON_HOLD`/`CONFIRMED` belong to the out-of-scope card
    pre-authorization extension.
  - Confirmed the return-redirect hash is a distinct, shorter formula
    (`ServiceID|OrderID`, no `Amount`) from the initiation hash.

### 2026-09-10 (initial draft)

- Initial draft, scoped to sandbox-only hosted PLN session creation, split
  from ITN/notification handling following the Tpay spec precedent.
- Documented the hash scheme (plain concatenation, not HMAC) confirmed
  against Autopay's own worked examples.
- Flagged status-query and refund endpoints, and the full optional-field
  hash order, as unconfirmed.
