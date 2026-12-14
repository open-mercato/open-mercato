---
pr: 7429
spec: .ai/specs/implemented/SPEC-057-2026-03-04-webhooks-module.md
---

## Bound outbound webhook response reads (#7429)

A webhook's `timeoutMs` now covers the receiver's response body as well as its headers. When the deadline expires after the headers arrive, the HTTP status still determines the outcome and the delivery log may contain a partial body. A connection error during the body read remains retryable and counts as one attempt.

The stored body is capped at 4096 UTF-8 bytes on a character boundary. The reader cancels the remaining body at the byte cap or deadline. Status and headers are recorded as soon as they arrive. A new attempt clears the previous attempt's response fields.

Check any delivery-log consumers that expect a complete body from slow receivers or rely on more than 4096 bytes of diagnostics.
