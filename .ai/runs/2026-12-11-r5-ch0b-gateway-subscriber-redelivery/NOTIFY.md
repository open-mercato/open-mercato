# Notify — 2026-12-11-r5-ch0b-gateway-subscriber-redelivery

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-11T12:12:00Z — run started
- Brief: Step CH0b of the eComm Release 5 re-landing — the four gateway payment subscribers rethrow retryable updateStatus failures; 404 and terminal 409 refusals stay reported and swallowed through reportGatewayStatusSyncFailure.
- External skill URLs: none
- Decision: all four Steps run inline (small, tightly coupled slice; executor overhead exceeds the work).
