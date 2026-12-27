---
pr: 14190
spec: .ai/specs/2026-09-22-assisted-selling.md
---

## Assisted selling: buyer thread routes bound to the cart token (#14190)

No migration and no ACL change. Four public storefront routes are added under `/api/assisted_selling/storefront`:

| Route | Purpose | Default limit per minute | Env prefix |
|---|---|---|---|
| `GET /thread` | The basket's open conversation: participants, the newest 100 messages oldest first with `messagesTruncated`, and the proposal ids | 120 | `RATE_LIMIT_ASSISTED_SELLING_THREAD_READ_*` |
| `POST /thread` | Open a conversation; `201` for a new one, `200` with `alreadyOpen: true` for the open one | 10 | `RATE_LIMIT_ASSISTED_SELLING_THREAD_OPEN_*` |
| `POST /thread/messages` | Post a plain-text buyer message, under any store mode | 30 | `RATE_LIMIT_ASSISTED_SELLING_THREAD_MESSAGE_*` |
| `GET /thread/events` | Change signal with an opaque cursor, `ETag` and `304` | 240 | `RATE_LIMIT_ASSISTED_SELLING_THREAD_EVENTS_*` |

Each prefix takes `_POINTS`, `_DURATION` and `_BLOCK_DURATION`.

- The routes read the cart token from the `X-Cart-Token` header only, never from a cookie. The tenant, organization and store come from the request's host, not from the token.
- An identified basket (one with a customer user) also needs that customer's session, as the portal cookie or a Bearer customer JWT (D-R5-21). Without it, with another customer's session, with an unknown or foreign token, or with a proposal cart's token, every route answers the same `404 cart_not_found`.
- All four routes answer `503 rate_limiter_unavailable` when no rate limiter is registered, the limiter is degraded, or the check throws. Each request counts against a per-IP bucket and a per-token bucket; the token bucket key is a digest, never the token.
- Set `RATE_LIMIT_TRUST_PROXY_DEPTH` to match your proxy chain. When the client IP cannot be read, only the per-token buckets apply, and the module logs this once per process (an error with telemetry in production, a warning otherwise).
- `GET /thread/events` returns `{ cursor, changed: true, threadUpdatedAt, proposalIds }` and never a message, line, price or name. Send the cursor back as `If-None-Match` (weak tags and lists are accepted) or as `?since=`; a match answers `304` with no body. A `since` the route did not issue answers `400`. `proposalIds` lists proposals updated after `since` minus 120 seconds of clock skew, or all of them without `since`. A staff reassignment also moves the cursor.
- Polling is the integrator's choice; Release 5 ships no client. The recommendation: every 5 s while the page is visible and a rep participant is present, 30 s while visible otherwise, paused while hidden, backing off to 120 s after a run of unchanged answers, with jitter, always sending `If-None-Match`.
- `customer_accounts` is a new optional dependency of `assisted_selling` (`optionalRequires`). Without it, identified baskets cannot use the buyer routes; guest baskets still can.

Opening emits `assisted_selling.thread.opened` and `assisted_selling.participant.joined`; posting emits `assisted_selling.message.posted`, after `assisted_selling.participant.joined` when the post added the buyer.
