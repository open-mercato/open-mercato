---
pr: 12972
---

## Security hardening follow-up for #12644 (#12972)

Apply the security module migration before starting upgraded application instances. It adds nullable verified-device reconciliation metadata to MFA receipts. Existing receipt and sign-in records remain readable.

- **Agent Orchestrator display-name RBAC (`packages/enterprise`)**: `GET /api/agent_orchestrator/audit/by-instigator/{humanUserId}` and `POST /api/agent_orchestrator/runs/{id}/review` now gate `humanUserName`, `actorUserName`, `onBehalfOfUserName`, and `reviewedByName` behind `auth.users.list` (for user names/emails) and `api_keys.view` (for API-key labels), scoped to the organizations authorized by each feature grant. Response schemas remain unchanged; callers without those grants receive `null` for display-name fields instead of email addresses.
- **Attachments reserved partition upload guard (`packages/core`)**: `POST /api/attachments` now rejects uploads targeting any partition in `RESERVED_SYSTEM_PARTITION_CODES` (both `formLogos` and `data_exit`) whether supplied via `partitionCode` or configured on a custom attachment field's `configJson.partitionCode`, returning HTTP `400`. Branded form logos continue to upload through `POST /api/forms/{id}/theme-logo` (`forms.design`).
- **Staff task status command authorization (`packages/core`)**: `staff.timesheets.tasks.status_change` now enforces `assertTaskProjectWriteAccess` directly in the command handler, matching `create`, `update`, and `delete` when invoked through `CommandBus`.
- **MFA login device cookie and known-device adoption (`packages/core`, `packages/enterprise`)**: `POST /api/auth/login` no longer mints or sets `om_device_id` before MFA completes and tags provisional `auth.login.success` events with `mfaPending: true`. The `om_device_id` cookie path is widened from `/api/auth` to `/api` so `POST /api/security/mfa/verify` and `POST /api/security/mfa/recovery` issue the cookie and reconcile `security_known_devices` idempotently after verification succeeds. The next completed sign-in migrates a valid legacy-path cookie to the new path and expires the legacy cookie.
- **Agent Orchestrator payment and retention guardrails:** IBAN recognition uses registry country lengths and checksum validation. Retention qualifiers require positive durations in supported languages.
