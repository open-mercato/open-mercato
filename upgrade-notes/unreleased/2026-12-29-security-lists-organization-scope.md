---
issue: 14636
---

## Organization-scoped reads for MFA enforcement policies and sudo rules (#14636)

No database migration.

- **Security API reads:** `GET /api/security/enforcement`, `GET /api/security/sudo/configs`, and `GET /api/security/sudo/configs/[id]` now filter organization-scoped rows to the organizations where the caller holds the required feature (`enforcementFeatureSets(audience)` for MFA enforcement policies and `security.sudo.view` for sudo rules). Tenant-wide and platform rows (`organizationId: null`) remain visible because they still apply to restricted administrators, while organization-scoped rows for other organizations are omitted from lists and return `404` from `GET /api/security/sudo/configs/[id]`.
- **Service compatibility:** `EnforcementActorContext.allowedOrganizationIds`, `EnforcementActorContext.allowedOrganizationIdsByAudience`, and `SudoAuthScope.allowedOrganizationIds` remain optional, so existing programmatic callers of `MfaEnforcementService.listPolicies` and `SudoChallengeService.listConfigs` / `getConfigById` keep working unchanged.
- **Operators:** Administrators who need to read MFA policies or sudo rules across all organizations in a tenant must hold the relevant security feature without an organization restriction.
