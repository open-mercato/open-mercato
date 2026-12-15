---
pr: 12207
spec: .ai/specs/2026-08-18-tenant-legal-documents-and-consent-versioning.md
---

## Legal documents and data-controller identity are now data, not package code (#12207)

**Database migrations included** (`content`: `legal_documents`, `legal_document_domains`; `auth`: `consent_events`, `consent_subjects`, and 4 nullable document columns on `user_consents`; `onboarding`: 3 nullable terms snapshot columns on `onboarding_requests`).

Public `/privacy` and `/terms` pages no longer hard-code Open Mercato vendor legal text or data-controller details inside `@open-mercato/content` or `@open-mercato/onboarding`. Instead, legal documents and controller identity are tenant-scoped database records with jurisdiction-neutral placeholder samples (marked with a warning banner) whenever nothing is published for the resolved scope.

### Deployment & Upgrade Runbook

1. Run database migrations:
   ```bash
   yarn db:migrate
   ```
2. Sync role ACL grants for existing tenants so `admin` and `employee` roles receive the new `content.legal_documents.view`, `content.legal_documents.manage`, and `directory.legal_entity.manage` features:
   ```bash
   yarn mercato auth sync-role-acls
   ```
3. Configure data-controller identity **before** publishing legal documents (publishing bakes `{{controllerName}}`, `{{controllerEmail}}`, `{{controllerAddress}}`, and `{{controllerRegistration}}` into an immutable snapshot — `import-legal-documents --publish` refuses to publish into an unconfigured scope unless `--allow-unconfigured-identity` is explicitly passed).
   - For the Open Mercato vendor / demo instance (monorepo root single command — idempotent on every re-deploy):
     ```bash
     yarn legal:import
     ```
   - For any downstream app or specific tenant (identity first, documents second):
     ```bash
     yarn mercato directory set-legal-entity --file ./path/to/legal-entity.json --scope tenant --tenant-id <uuid>
     yarn mercato content import-legal-documents --dir ./path/to/legal-docs --scope tenant --tenant-id <uuid> --publish
     ```

### Public `/privacy` and `/terms` Host Classification Rule

On unauthenticated `/privacy` and `/terms` requests, the scope is derived strictly from the normalized request host (`X-Forwarded-Host` → `Host`) in this exact order — **no query parameter, custom header, cookie, or session selects a tenant**:

1. **Platform host** (`PLATFORM_DOMAINS`, defaulting to `localhost,openmercato.com`): resolves the default tenant configured via `LEGAL_DOCUMENTS_DEFAULT_TENANT_ID` (takes precedence) or the **Public access** card on `/backend/content/legal-documents`, else instance-scope (`tenant_id IS NULL`) rows, else the neutral sample + banner.
2. **Bound tenant domain** (`legal_document_domains`, managed from the **Public access** card by super administrators): resolves that tenant's published rows (`tenant_id = :t` only — never inheriting instance rows), else the neutral sample + banner.
3. **Unknown host** (unbound, malformed, missing, or DB lookup failure): always renders the neutral sample + banner. Neither instance rows nor default-tenant rows ever leak to unknown hosts.

For full operator guidance (including `mercato auth erase-consent-subject`, `v2:`/`cev1:` consent seals, and checkout defaults), see the [Legal Documents & Consent Versioning User Guide](../../apps/docs/docs/user-guide/legal-documents-and-consent.mdx).

### Deprecations & Compatibility

- `computeConsentIntegrityHash` (`@open-mercato/core/modules/auth/lib/consentIntegrity`) is `@deprecated` (`earliest-removal=0.13.0`); use `computeConsentStateIntegrityHash` (`v2:`) or `computeConsentEventIntegrityHash` (`cev1:`). Pre-existing v1 hashes continue to verify unchanged via prefix dispatch in `verifyConsentIntegrityHash`.
- Hostname normalization helpers moved to `@open-mercato/shared/lib/hostname`; existing `@open-mercato/core/modules/customer_accounts/lib/*` imports remain bridged as re-exports.
- `GET /api/checkout/pay/[slug]` adds an optional additive `legalEntity: { name: string } | null` property.
