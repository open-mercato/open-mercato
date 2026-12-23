# Match stale push receipts to the sent token generation

Status: Implemented, pending review. Related: #8599, #7939.

## Problem and design

PR #7939 added a locked token comparison to device deactivation and coordinated it with registration and update. This protects a device that changes after the receipt sweep reads it. It cannot protect a registration that changes during the original provider send: a receipt-time read sees the refreshed version, and a token suffix match cannot distinguish the two sends.

For successful sends to providers with a receipt checker, the worker stores the hash and version of the token used for the send in the existing `provider_response` JSON. The receipt sweep compares that recorded generation with the current device and passes the same expectation to the existing devices command, which compares it again under the row lock. Receipt marks are still flushed before command dispatch, and one sweep queues at most one matching deactivation per device.

## Migration & Backward Compatibility

No migration, dependency or device-command change. Legacy deliveries and deliveries missing a version can still be marked checked and unregistered. They cannot authorize deactivation without the sent generation. The delivery detail API omits the internal generation; provider metadata and the public last-eight-character token snapshot remain available.

## Coverage

- Push worker unit: refresh the device during the provider call and assert that the stored generation matches the token used to send.
- Receipt unit: keep a refreshed version with identical token text, a different token with the same suffix, and an active device with a legacy receipt. Continue to deactivate a matching generation once.
- PostgreSQL device regression from #7939: check locked comparison, writer ordering, and scope.
- Integration: `TC-PUSH-001` checks the delivery detail response omits internal generation metadata. `TC-PUSH-008` and `TC-PUSH-010` cover matching and stale receipts using the fake Expo provider.

## Changelog

- 2026-11-04: Documented the conditional device deactivation design subsequently shipped in #7939.
- 2026-11-18: Added the send-time token generation to receipt cleanup.
- 2026-12-01: Consolidated the patch around the locked command and database tests now on main.
