---
pr: 12784
spec: .ai/specs/2026-11-20-issue-7674-notification-target-mutation-guards.md
---

## Notification action target mutation guards (#12784)

**STABLE API behavior change; Emergency Security Exception approved by `@pkarw` on 2026-12-16 (supersedes #10916, closes #7674).**

`POST /api/notifications/:id/action` now applies the target resource's mutation guards before dispatching a declared command. A guard rejection leaves the notification pending and preserves the guard's response status and body. Existing staff leave notifications already identify their target and need no data change.

- **Custom notification producers:** persist the target's `sourceEntityId` and organization, and declare `mutationGuard: { resourceKind, operation? }` on the server-registered `NotificationTypeAction`. The operation defaults to `update` and also accepts `delete`, or `create` for a preassigned source ID that the command uses. Built-in staff leave decisions and workflow quick completion always require an update guard for their known resource kind and a matching stored source type. Workflow quick completion checks current task visibility and ownership before running the target guards.
- **Organization scope:** select the target organization before running an org-bound action. Server-side callers executing a tenant-wide action must pass an unrestricted organization scope explicitly as `organizationIds: null`. A rejected organization selection returns the standard `organization_selection_invalid` (422) response before any notification action runs. Command actions without a resolvable target return the existing `notification_action_forbidden` error instead of executing without target guards.
- **Clients:** handle target-guard failures (including `403`, `409`, and `423`) without assuming the action completed. Resolve the guard conflict and retry the same notification.
- **Operators:** inventory custom action declarations and pending notifications missing target data before deployment, update the producers or declarations, and deploy them together with this change. No database migration or startup setting is added.
- **Compatibility:** an unguarded compatibility fallback would preserve the bypass. Deprecation steps 1–3 were waived by `@pkarw` on 2026-12-16 under the Emergency Security Exception. See [the specification](../../.ai/specs/2026-11-20-issue-7674-notification-target-mutation-guards.md).
