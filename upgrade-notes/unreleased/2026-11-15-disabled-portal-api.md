---
pr: 9582
spec: .ai/specs/implemented/SPEC-060-2026-03-04-customer-identity-portal-auth.md
---

## Portal API access (#9582)

**Clients** — a tenant with `portal_enabled=false` now receives 403 from customer
signup, login, magic links, email verification, password reset, invitation acceptance,
session refresh and authenticated portal APIs. Existing cookie and bearer sessions
cannot bypass this setting. Handle 403 as portal unavailable and avoid retrying sign-in.
Logout remains available. Routes, payloads and cookie names are unchanged.

**Operators** — enable `portal_enabled` for a tenant that needs customer API access.
Missing toggles retain the enabled default. An invalid toggle value/type returns 503
and needs correction in feature-toggle configuration. Existing toggle-cache behavior
still applies. No database migration is required, and no accounts or sessions are
deleted. Previously issued tokens remain unused when blocked by the new check and
work after re-enabling until their original expiry. A compatibility bridge would
preserve the disabled-portal bypass. See the
[spec's Migration & Backward Compatibility](../../.ai/specs/implemented/SPEC-060-2026-03-04-customer-identity-portal-auth.md#migration--backward-compatibility).

A named human maintainer must still acknowledge the emergency waiver of
deprecation steps 1–3. See the [security exception record](../security-exceptions/2026-11-15-disabled-portal-api.md).
