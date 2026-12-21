---
pr: 12784
surface: "Dashboard user widget settings HTTP API"
classification: STABLE
waiver_by: "@pkarw"
spec: .ai/specs/implemented/SPEC-010-2026-01-27-dashboard-widget-visibility.md
---

## Dashboard user widget target scope (2026-11-16, #12784)

Settings are resolved in the target user’s tenant and organization. Keeping caller-selected scope as an alternate storage path would preserve the authorization flaw.

Deprecation steps 1–3 were waived by `@pkarw` on 2026-12-16 under the Emergency Security Exception (supersedes #9689). See the [widget visibility spec](../../.ai/specs/implemented/SPEC-010-2026-01-27-dashboard-widget-visibility.md) and [upgrade notes](../unreleased/2026-11-16-dashboard-user-widget-target-scope.md) for compatibility and migration guidance.
