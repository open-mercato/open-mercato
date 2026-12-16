---
kind: compatibility-record
---

## Tenant legal documents, shared hostname helpers, and consent integrity v2 (2026-12-12)

PR #12207 introduces three contract-surface changes under the additive/bridged deprecation policy in `.ai/specs/2026-08-18-tenant-legal-documents-and-consent-versioning.md`:

1. **`computeConsentIntegrityHash` deprecated (`@open-mercato/core/modules/auth/lib/consentIntegrity`, `earliest-removal=0.13.0`)**: The legacy 7-field pipe-delimited v1 builder is frozen byte-for-byte for backward verification of existing `user_consents` rows. New projection writes use `computeConsentStateIntegrityHash` (`v2:` JSON payload) and append-only ledger rows use `computeConsentEventIntegrityHash` (`cev1:` JSON payload sealing `subject_ref`). `verifyConsentIntegrityHash` dispatches on stored prefix (`v2:` vs bare 64-hex v1) and returns `false` for unknown prefixes.
2. **Hostname helpers extracted to `@open-mercato/shared/lib/hostname`**: `normalizeHostname`, `tryNormalizeHostname`, `HostnameNormalizationError`, `platformDomains`, and `readForcedHost` now live in `@open-mercato/shared/lib/hostname`. Previous import paths under `@open-mercato/core/modules/customer_accounts/lib/` re-export every symbol unchanged so downstream callers require zero immediate edits.
3. **Additive public checkout pay-page field**: `GET /api/checkout/pay/[slug]` and `GET /api/checkout/templates/[id]/preview` include an additive optional `legalEntity: { name: string } | null` field consumed by `PayPageFooter`.

See [the upgrade note](../unreleased/2026-12-12-tenant-legal-documents-and-consent-versioning.md) for deployment and ACL sync steps.
