---
pr: 12212
spec: .ai/specs/2026-12-10-notification-fanout-organization-scope.md
---

## Organization-scoped notification fan-out (#12212)

When calling feature fan-out with an organization, the service now checks access to that organization by default. For intentionally tenant-wide content, pass `restrictRecipientsToOrganization: false` explicitly. Review downstream notification callers before deployment where they relied on the previous implicit tenant-wide behavior.
