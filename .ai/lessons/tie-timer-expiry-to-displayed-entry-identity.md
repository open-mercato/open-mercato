---
title: "Tie timer expiry to the displayed entry identity"
modules: ["ui", "audit_logs"]
areas: ["backend-ui", "testing"]
topics: ["timers", "undo", "bulk-operations", "stale-callbacks", "test-timeouts"]
---

# Tie timer expiry to the displayed entry identity

A banner timer can fire after its operation joins a newer synthetic bulk entry and before React cleans up the old passive effect. Searching bulk member tokens for the expiry boundary then deletes newer work along with the old operation. Match the displayed entry's own undo token; a member token absorbed into a newer group is stale and leaves that group intact. A displayed bulk still expires through its synthetic token.

Verify the combined race through the real banner and store: advance to just before expiry, push a newer operation, coalesce both entries, and fire the captured timer in the same act block before effect cleanup. Separate tests for ungrouped newer work and ordinary bulk expiry do not cover this sequence.

Browser cases that advance virtual time keep the shared runner timeout. Simulating a long expiry does not require the same amount of wall-clock time or a per-test timeout override.
