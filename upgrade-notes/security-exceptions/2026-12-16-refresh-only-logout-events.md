---
pr: 12784
surface: "Staff logout event emission after access-token expiry (`POST /api/auth/logout`, `auth.logout`)"
classification: STABLE
waiver_by: "@pkarw"
spec: .ai/specs/2026-11-10-bearer-logout-session-revocation.md
---

## Refresh-session-only logout event emission (2026-12-16, #12784)

STABLE §5/§7: Staff `POST /api/auth/logout` now resolves and emits `auth.logout` when an expired or missing access token accompanies a valid remember-me refresh session that this request revokes. Keeping a bridge that silently drops logout audit/security events after access-token expiry would retain the audit-trail gap.

Deprecation steps 1–3 were waived by `@pkarw` on 2026-12-16 under the Emergency Security Exception (supersedes #10777, closes #7380). See the [upgrade notes](../unreleased/2026-12-11-refresh-only-logout-events.md) and [bearer logout spec](../../.ai/specs/2026-11-10-bearer-logout-session-revocation.md).
