---
pr: 12784
spec: .ai/specs/2026-11-10-bearer-logout-session-revocation.md
---

## Refresh logout (#12784)

**STABLE event/auth behavior change; Emergency Security Exception approved by `@pkarw` on 2026-12-16 (supersedes #10777, closes #7380).**

A staff logout after access-token expiry now emits `auth.logout` if the refresh session is eligible and this request deletes it. The payload uses the session user's tenant and organization, with `sessionRevoked: true`. When refresh-only requests race, only the request that deletes the session emits the event. An already-revoked session or a failed deletion emits no refresh-only event. Verified staff access-token logout keeps its existing behavior.

Workflow triggers, webhooks and custom subscribers listening to `auth.logout` receive these additional successful logouts. Check any downstream action that assumed an access token was still valid, and use the event's user and scope fields to process it. This change uses the existing database schema. Deprecation steps 1–3 were waived by `@pkarw` on 2026-12-16 under the Emergency Security Exception.
