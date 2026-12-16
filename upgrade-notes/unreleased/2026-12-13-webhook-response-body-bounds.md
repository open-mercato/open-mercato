---
pr: 7429
spec: .ai/specs/implemented/SPEC-057-2026-03-04-webhooks-module.md
---

## Outbound webhook delivery timeout now covers the response body (#7429, #7226)

No database migration.

- A webhook's `timeoutMs` used to stop at the response headers; it now also covers reading the receiver's response body. A receiver that sends its status and headers but does not finish the body in time is classified by its status, with the body received so far: a cut-off 2xx is recorded as `delivered` with no error message, so its `responseBody` may be incomplete.
- The stored `responseBody` is now at most 4096 UTF-8 bytes (previously 4096 UTF-16 code units), cut on a character boundary, and the connection is closed once 4096 bytes have been read or the timeout fires.
- `responseStatus` and `responseHeaders` are recorded as soon as the headers arrive, so a connection that fails mid-body keeps them. A connection error during the body read remains retryable and counts as one attempt. `responseStatus`, `responseHeaders` and `responseBody` are cleared when an attempt starts, so the previous attempt's response is no longer shown once a new attempt begins.
- **Action for module/app authors:** none, unless you read `responseBody` from delivery logs and expect more than 4096 bytes or a complete body from slow receivers.
