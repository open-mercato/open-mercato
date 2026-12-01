# Verify the exact Microsoft 365 refresh scopes

Source doc: .ai/specs/2026-09-04-ms365-graph-email-channel.md

## Goal

Resolve CodeQL alert 241 in the Microsoft 365 adapter test and verify that the refresh request uses the scopes granted at consent.

## Scope

Update the OAuth refresh unit test in `channel-ms365`. Keep the Microsoft 365 adapter, provider configuration, and dependencies unchanged.

## Implementation Plan

### Phase 1: Verify the refresh request

1.1 Assert that the OAuth client receives exactly the granted scopes. Run the adapter tests and verify that the assertion catches a missing scope.

### Phase 2: Validate the branch

2.1 Run the configured validation commands and obtain an independent review of the test change.

## Risks

CodeQL flagged a substring assertion in test code. The regression should check both scope selection and completeness. The previous scanner run reported an unrelated Checkout typecheck failure in a file that is unchanged on this base.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Verify the refresh request

- [ ] 1.1 Assert that the OAuth client receives exactly the granted scopes

### Phase 2: Validate the branch

- [ ] 2.1 Run the configured validation commands and obtain an independent review
