---
pr: 9689
surface: Dashboard user widget settings HTTP API
classification: STABLE
waiver_by: pending
spec: .ai/specs/implemented/SPEC-010-2026-01-27-dashboard-widget-visibility.md
---

## Dashboard user widget target scope (2026-11-16)

Settings are resolved in the target user’s tenant and organization. Keeping caller-selected scope as an alternate storage path would preserve the authorization flaw. Named maintainer approval for the selector and stored-row behavior is pending.

See the [widget visibility spec](../../.ai/specs/implemented/SPEC-010-2026-01-27-dashboard-widget-visibility.md) for compatibility and migration guidance.
