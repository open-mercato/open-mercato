# Content Package — Agent Guidelines

Use `@open-mercato/content` for tenant-scoped legal documents (`/privacy`, `/terms`), public host classification, and neutral fallback samples.

## Always

- Keep public legal pages (`/privacy`, `/terms`) Server Components with `export const dynamic = 'force-dynamic'` and zero client-side data fetching.
- Resolve legal documents **scope-exactly**: tenant contexts query ONLY `tenant_id = :t` (never inheriting `tenant_id IS NULL` instance rows); instance rows serve ONLY classified platform hosts.
- Classify public request hosts strictly in order via `lib/publicTenantScope.ts`: `platformDomains()` first → `legal_document_domains` binding lookup → unknown host (neutral sample + warning banner). Never honor query params, cookies, or session headers to switch tenants on public legal pages.
- Treat published `LegalDocument` rows as immutable: reject update and delete with `409` once published; create a new draft version (`max + 1`) for edits.
- Bake `{{controllerName}}`, `{{controllerEmail}}`, `{{controllerAddress}}`, and `{{controllerRegistration}}` once at publish time into `published_locales` and compute canonical `sha256:<hex>` `content_hash`.
- Support optimistic locking (`updated_at` / `updatedAt`) on `LegalDocument` and `LegalDocumentDomain` mutations.
- Use `useT()` / `resolveTranslations()` for all UI chrome; allowlist neutral English sample prose only in `packages/content/src/modules/content/i18n/.hardcoded-allowlist.json`.
- Soft-resolve cross-module peers (`legalEntityService`, `moduleConfigService`, `rbacService`) via `lib/tryResolve.ts`; never import peer modules directly.

## Ask First

- Ask before changing the public host classification order, adding new legal document kinds with special-cased routing, or changing canonical `content_hash` serialization.
- Ask before changing `legal_documents` or `legal_document_domains` public API response shapes or ACL feature IDs.

## Never

- Never hard-code vendor legal entity details (company name, KRS/NIP/REGON, share capital, address, email) in package source or locales. Reference `config/legal/` only from deployment scripts/CLI invocations, never from module code.
- Never seed vendor legal texts from an ORM migration or `setup.ts` (`seedDefaults`). Legal texts are loaded explicitly via `mercato content import-legal-documents`.
- Never let a tenant-scoped actor write `legal_document_domains` or `public-access` settings; those writes require super-administrator authority.
- Never let `GET /api/content/legal-documents/current` return a built-in sample or an instance row for a tenant-scoped caller.

## Validation Commands

```bash
yarn generate
yarn workspace @open-mercato/content build
yarn workspace @open-mercato/content typecheck
yarn workspace @open-mercato/content test
yarn i18n:check-sync
yarn check:module-coupling --fail
```

## Module Structure

```
packages/content/src/modules/content/
├── acl.ts                   # content.legal_documents.view / .manage
├── setup.ts                 # defaultRoleFeatures (admin: both, employee: view)
├── privacy.ts               # exempts legal_documents & legal_document_domains
├── events.ts                # content.legal_document.published
├── di.ts                    # legalDocumentService
├── cli.ts                   # mercato content import-legal-documents
├── data/                    # LegalDocument, LegalDocumentDomain, validators
├── migrations/              # ORM migrations + .snapshot-open-mercato.json
├── commands/                # draft CRUD + domain bindings (with undo & 409 guards)
├── subscribers/             # cache invalidation on publish
├── lib/                     # service, contentHash, tokens, publicTenantScope, sampleDocuments, importer
├── api/                     # legal-documents, [id]/publish, current, public-access, legal-document-domains
├── backend/                 # Server Component admin pages (/backend/content/legal-documents*)
├── components/              # <300 LOC client islands (table, editor, locale tabs, public access)
├── frontend/                # SSR /privacy and /terms + ContentLayout
└── i18n/                    # en, de, es, pl, ko + .hardcoded-allowlist.json
```
