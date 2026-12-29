---
spec: .ai/specs/enterprise/2026-11-15-sso-authority-ceiling.md
---

## SCIM leaver deprovisioning and 403 refusal audit logging (#14646)

No database migration.

- Added `SsoAuthorizationService.assertDeprovisionAccount()` (additive; custom overrides lacking this method continue falling back to `assertAccount()`).
- Pure SCIM deprovisioning (`DELETE /api/sso/scim/v2/Users/:id` and `PATCH /api/sso/scim/v2/Users/:id` setting only `active: false`) on linked non-superadmin human accounts now succeeds even when the SSO configuration author or SCIM token creator has left, been deactivated, or lost management permissions, ensuring leavers lose session and password access immediately.
- Super administrator targets, provenance-free legacy configurations/tokens, directory reads, creates, links, reactivations, and attribute-changing `PATCH` operations (including `PATCH` mixing `active: false` with attribute edits) keep the full active-author authority check.
- Refused SCIM requests (`403`) are now persisted outside the rolled-back transaction in `scim_provisioning_log` (`GET /api/sso/scim/logs`) with `response_status = 403` and `error_message`.
