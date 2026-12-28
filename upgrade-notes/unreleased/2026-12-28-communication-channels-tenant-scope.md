---
pr: 14692
spec: .ai/specs/2026-07-03-push-channels-tenant-scope.md
---

## Tenant-wide communication channels require all-organization access (#14692)

No database migration is required (fixes #14666).

- Administrators whose role is restricted to a subset of organizations now receive `403` (instead of `201` or `204`) when calling `POST /api/communication_channels/channels/connect/tenant-credentials` or when deleting or mutating an org-less tenant-wide channel (`organization_id IS NULL`, such as FCM, APNs, or Expo push channels) via `DELETE /api/communication_channels/admin/channels/[id]`, `POST /api/communication_channels/channels/[id]/poll-now`, `POST /api/communication_channels/channels/[id]/test-send`, `POST /api/communication_channels/channels/[id]/import-history`, `POST /api/communication_channels/channels/[id]/push/register`, or `PUT /api/communication_channels/channels/[id]/inbound-sources`.
- Administrators with unrestricted all-organization access (`organizations: null` or super-admins) keep access to connect, rotate credentials on, mutate, and delete tenant-wide channels regardless of which organization is currently selected in the top switcher.
- Organization-limited administrators keep read visibility of tenant-wide channels and keep full management and deletion access for shared channels scoped to their allowed organizations.
- Operators who previously delegated tenant push-channel management to an organization-limited role should assign a role with unrestricted all-organization access for `communication_channels.connect_tenant_channel`, `communication_channels.admin`, `communication_channels.manage`, `communication_channels.channel.import_history`, `communication_channels.channel.push.manage`, and `communication_channels.channel.inbound_sources.manage`.
