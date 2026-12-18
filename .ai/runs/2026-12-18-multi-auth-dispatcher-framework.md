# Typed authentication for module API routes

Source doc: .ai/specs/2026-12-18-multi-auth-dispatcher-framework.md  
Design PR: #13072  
Issue: #1518

## Progress

PR: #13073

- [x] Establish the upstream baseline and review the opt-in design.
- [x] Add typed dispatcher verification, optional SSO integration, and in-process caller protection.
- [x] Add generation checks, audit output, standalone parity, and focused tests.
- [ ] Run focused validation and the configured full gate.
- [ ] Complete current-head review and follow the configured QA policy.

## Scope

The catch-all dispatcher, API metadata generation, audit, and standalone template share the new auth contract. Existing portal and SCIM endpoints retain their credential handling and response contracts.
