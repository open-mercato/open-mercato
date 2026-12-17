# Replay windows for custom webhook sources

## TLDR

A module-defined webhook source can supply a way to extract a signed delivery timestamp. The receiver checks the timestamp against that source's tolerance before recording or dispatching the delivery.

## Overview

Extends [Inbound Webhook Handlers, §10.4](2026-03-23-inbound-webhook-handlers.md#104-replay-protection). Tracks GitHub issue #10921. Integration authors with custom signature protocols can use the receiver's freshness policy for each registered source.

## Problem statement

The receiver currently interprets Standard Webhooks and Svix timestamp headers before either verification path. A module whose provider uses another timestamp format must implement its own freshness check. A provider with a different interpretation of a standard header can also be rejected before its verifier runs.

## Proposed solution and API contract

- Add optional `timestampExtractor(body, headers)` and `toleranceSeconds` properties to `WebhookSourceConfig`. Extractors may return nonnegative integer Unix seconds as a number or a decimal string, a timezone-qualified ISO timestamp string, or a `Date`. `undefined` signals a missing timestamp.
- Run the extractor after a tenant configuration's verifier authenticates the delivery and before event extraction or receipt creation. A verifier for an opted-in source must authenticate the exact timestamp consumed by the extractor. If a custom message ID is provided, the verifier must authenticate it too. [OWASP Webhook Security](https://cheatsheetseries.owasp.org/cheatsheets/Webhook_Security_Cheat_Sheet.html)
- A source with an extractor owns its timestamp format and uses its own freshness rule in place of the generic header gate. Its receipt uses the source's message ID extractor when provided, with a request-body digest as the fallback.
- The window is inclusive and symmetric. A source override takes precedence over the existing environment tolerance and its 300-second default. Overrides must be nonnegative safe integers. A missing, invalid, or out-of-window timestamp returns the established HTTP 400 replay-window error. A signature failure keeps the established HTTP 401 response.
- Existing sources without an extractor and legacy adapters retain their current checks and receipt keys.

## Architecture and data model

The existing inbound route applies the check between source verification and receipt ingestion. Source registration, persistent storage, queue contracts, and startup use the existing paths. No migration or operator configuration is required.

## Resolved assumptions (autonomous defaults)

| Question | Decision |
| --- | --- |
| Where to validate freshness | Validate after the source verifier succeeds. |
| How to resolve header collisions | The opted-in source interprets its provider's headers. |
| How to handle absent timestamps | Reject the delivery as outside the replay window. |
| Which provider contracts to extend | Extend module-defined sources. Legacy adapters retain the existing path. |

## Delta

- **ADDED** When a registered source opts into freshness checking and its verifier authenticates a delivery, then a valid timestamp inside the source window allows the existing receipt and queue flow.
- **ADDED** When an authenticated delivery's timestamp fails validation, then the receiver returns 400 before creating a receipt or queue job.
- **ADDED** When a verifier rejects a delivery, then the extractor is never called.

## Implementation plan

1. Add the source options and validate the timestamp after source authentication using the shared tolerance primitive.
2. Extend the inbound route integration harness to cover acceptance, expired and future timestamps, malformed or missing timestamps, source-specific and default tolerance, signature failure, duplicate handling, and the unchanged legacy check. Exercise the real route with a registered test source and inspect receipt and queue side effects.
3. Link this extension from the inbound handlers spec and record validation results in the implementation PR.

## Risks, impact, and compatibility

| Risk | Mitigation |
| --- | --- |
| A source accepts an unauthenticated timestamp | The verifier must authenticate the extracted timestamp. The receiver checks freshness only after verification. |
| A malformed timestamp or tolerance accidentally admits a delivery | Validate shape and numeric bounds and reject invalid values before receipt ingestion. |
| Existing sources or adapters change behavior on upgrade | The source options are additive and the default path stays in place. |

## Final compliance report

Existing tenant selection, rate limits, signature verification, response contracts, and delivery queues apply. Review the implementation against the route integration tests before merge.

## Changelog

- 2026-12-13 | Proposed per-source replay windows and defined compatibility and verification requirements.
