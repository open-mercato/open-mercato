---
pr: 13028
surface: "Customer portal authentication and authenticated API requests (STABLE §7)"
classification: STABLE
waiver_by: pending
spec: .ai/specs/implemented/SPEC-060-2026-03-04-customer-identity-portal-auth.md
---

## Disabled portal API access (2026-11-15)

When a tenant disables its portal, customer authentication, refresh and protected
Customer Accounts APIs return 403, including requests using existing cookies or bearer tokens.
Keeping the previous HTTP behavior during deprecation would let customers bypass
the tenant's access restriction. Logout remains available for revocation.

Clients must handle 403 as portal unavailability. Operators who need customer API
access must enable the tenant portal. See the [upgrade guide](../unreleased/2026-11-15-disabled-portal-api.md)
and [compatibility rationale](../../.ai/specs/implemented/SPEC-060-2026-03-04-customer-identity-portal-auth.md#migration--backward-compatibility-for-portal-availability).

A named human core maintainer's acknowledgment of the emergency waiver of
deprecation steps 1–3 is pending for PR #13028, which carries forward #9582 (issue #9162).
