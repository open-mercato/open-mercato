---
spec: .ai/specs/2026-12-22-session-cookie-prefix-and-uniqueness.md
---

## Optional session-cookie prefixes and duplicate rejection (#14049)

`OM_SESSION_COOKIE_PREFIX` defaults to empty and accepts `__Host-` or `__Secure-`. Prefixing requires HTTPS; all instances must use the same value. Enabling it requires users to sign in again because old cookie names are not accepted as fallbacks. Reverting can reactivate still-valid historical unprefixed cookies; clear historical cookies and revoke old sessions for a clean cutover. `__Host-` uses Secure and Path=/ without Domain.

Clients with custom cookie readers must follow the configured active staff/portal access and refresh names, or use bearer authentication. Send one cookie per active name; ambiguous duplicates are rejected before authentication. Operators encountering duplicate rejection should clear stale browser cookies for parent domains and historical paths. No database migration or default-name change occurs.
