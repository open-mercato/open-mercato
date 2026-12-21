## Record-lock settings tenant scope (2026-12-14)

[PR #10117](https://github.com/open-mercato/open-mercato/pull/10117) addresses issue #3889.

- **STABLE:** `RecordLockService.saveSettings` requires a trusted tenant ID. The security waiver is pending named approval.
- **ADDITIVE:** Tenant selection for `getSettings`, versioned service methods, and the settings API's optimistic-lock header and response version.

Pass the tenant ID from trusted operation context when saving tenant settings. See the [migration and compatibility specification](../../.ai/specs/enterprise/implemented/SPEC-ENT-003-2026-01-23-record-locking-module.md#migration--backward-compatibility).
