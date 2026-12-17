---
pr: 12784
surface: "Notification action execution HTTP API (STABLE §7)"
classification: STABLE
waiver_by: "@pkarw"
spec: .ai/specs/2026-11-20-issue-7674-notification-target-mutation-guards.md
---

## Notification action target mutation guards (2026-12-16, #12784)

STABLE §7: `POST /api/notifications/:id/action` now enforces the target resource's mutation guards and target authorization before dispatching a declared command, returning `notification_action_forbidden` when a command action lacks a resolvable target or target guard declaration. Providing an unguarded compatibility bridge would retain the mutation-guard bypass.

Deprecation steps 1–3 were waived by `@pkarw` on 2026-12-16 under the Emergency Security Exception (supersedes #10916, closes #7674). See the [upgrade notes](../unreleased/2026-12-16-notification-action-target-guards.md) and [specification](../../.ai/specs/2026-11-20-issue-7674-notification-target-mutation-guards.md).
