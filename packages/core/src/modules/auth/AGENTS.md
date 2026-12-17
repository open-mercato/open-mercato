# Auth Module — Agent Guidelines

The auth module handles authentication, authorization, users, roles, and RBAC.

## Always

1. Hash and verify passwords only through `getPasswordHasher()` (`@open-mercato/shared/lib/auth/passwordHasher`) — bcrypt cost 10 by default, Argon2id with `OM_PASSWORD_HASH=argon2id`. Never call `bcryptjs` directly for passwords.
2. Use `findWithDecryption` / `findOneWithDecryption` for user queries.
3. Use declarative `requireFeatures` in page/API metadata for access control; never add role-name guards such as `requireRoles: ['admin']`.
4. Declare every module feature in `acl.ts` and seed role grants through `setup.ts`.
5. Use wildcard-aware helpers such as `matchFeature`, `hasFeature`, and `hasAllFeatures` when inspecting raw granted features.
6. Direct SQL maintenance writes must preserve ORM lifecycle effects: advance `updated_at` in the same guarded user update. Test successful version advancement and rejected stale-write version preservation against PostgreSQL.

## Ask First

- Ask before changing session token format, RBAC semantics, wildcard matching, super-admin behavior, or tenant provisioning outputs.
- Ask before changing login/reset/invitation error messages because auth messages can leak account existence.

## Never

- Never log credentials, password reset tokens, session tokens, or decrypted user secrets.
- Never reveal whether an email exists through auth error messages.
- Never check raw ACL arrays with `includes(...)`, `Set.has(...)`, or ad hoc wildcard logic.
- Never authorize a new page or API by mutable role name; declare a stable feature and gate with `requireFeatures`.

## Validation Commands

```bash
yarn generate
yarn workspace @open-mercato/core build
yarn workspace @open-mercato/core test
```

## Data Model

- **Users** — system users with credentials, profile, preferences
- **Roles** — named role definitions
- **Role ACLs** — feature permissions assigned to roles
- **User ACLs** — per-user feature overrides
- **Sessions** — JWT-based authentication sessions

## Authentication Flow

1. User submits credentials via `/api/auth/session` (POST)
2. Password verified with `passwordHasher` (an outdated hash is re-hashed after a successful login)
3. JWT session token issued
4. Session attached to requests via middleware

### Security Rules

- Hash passwords through `getPasswordHasher()`; timing floors use `equalizeTiming()`
- **Never log credentials**
- Return minimal error messages — never reveal whether an email exists
- Use `findWithDecryption`/`findOneWithDecryption` for user queries

## RBAC Implementation

### Two-Layer Model

1. **Role ACLs** — features assigned to roles (admin, employee, etc.)
2. **User ACLs** — per-user overrides (additional features or restrictions)

Effective permissions = Role features + User-specific features.

### Features

Features are string-based permissions: `<module>.<action>` (e.g., `users.view`, `users.edit`).

- Every module MUST expose features in `acl.ts`
- Features are assigned to roles and users through ACLs
- Pages/APIs use `requireFeatures` in metadata for access control
- Server-side check: `rbacService.userHasAllFeatures(userId, features, { tenantId, organizationId })`
- Wildcards are first-class stored grants, but server decisions MUST flow through `rbacService.userHasAllFeatures` or shared `authorizeFeatures`.
- Nulled ACL overrides, disabled modules, and organization scope are evaluated before the super-admin bypass.
- Use `rbacService.getEffectiveFeatures` for chrome/capability payloads; it expands wildcards to concrete active IDs.
- Keep `matchFeature` / `hasFeature` / `hasAllFeatures` for browser checks over effective projections and isolated matching utilities, not server authorization.

### Special Flags

- `isSuperAdmin` — bypasses stored-grant matching, but not invalid scope, disabled modules, or nulled ACL features
- Organization visibility list — restricts which organizations a user can access

### Declarative Guards

Use declarative feature guards in page/API metadata. API metadata is per HTTP method:

```typescript
export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['auth.users.list'] },
  POST: { requireAuth: true, requireFeatures: ['auth.users.create'] },
}
```

For `page.meta.ts`, export the same `requireAuth: true` and `requireFeatures: [...]` fields at the page metadata top level. `requireRoles` remains a deprecated compatibility field for old registrations; never use it for new authorization.

## Key Directories

| Directory | Purpose |
|-----------|---------|
| `api/admin/` | Admin user management endpoints |
| `api/profile/` | User profile endpoints |
| `api/reset/` | Password reset flow |
| `api/roles/` | Role management endpoints |
| `api/session/` | Authentication (login/logout) |
| `api/users/` | User CRUD endpoints |
| `api/sidebar/` | Sidebar configuration |
| `api/locale/` | User locale preferences |
| `backend/auth/` | Login and auth pages |
| `backend/roles/` | Role management pages |
| `backend/users/` | User management pages |
| `commands/` | User/role management commands |
| `emails/` | Password reset, invitation emails |
| `frontend/reset/` | Public password reset page |
| `services/` | Auth services (RBAC, session) |

## Adding New Features

When adding features to any module:

1. Declare in `acl.ts`: `export const features = ['module.view', 'module.edit', ...]`
2. Add to `setup.ts` `defaultRoleFeatures` so roles are seeded during tenant creation
3. Guard pages/APIs with `requireFeatures` in metadata
4. For tenants that already exist (production, staging, demo), run `yarn mercato auth sync-role-acls --tenant <id>` after deploying — this re-applies `defaultRoleFeatures` idempotently so the new features land in existing `RoleAcl` rows. `setupTenantAndPrimaryUser` only runs during the initial tenant bootstrap.

```typescript
// acl.ts
export const features = ['my_module.view', 'my_module.manage']

// setup.ts
export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    admin: ['my_module.*'],
    employee: ['my_module.view'],
  },
}
```

When exposing helper endpoints such as `/api/auth/feature-check`, keep wildcard handling normalized for callers. If a consumer bypasses the endpoint and reads raw ACL grants directly, it must apply wildcard-aware matching itself.

## Scriptable Tenant Provisioning

`mercato auth setup` is the scripting-friendly counterpart to interactive `mercato init`. Both call the same `setupInitialTenant` helper, so behaviour is identical for tenant + organization + admin user + role ACLs + `onTenantCreated` lifecycle hooks.

For non-interactive callers (staging seeding, sales-engineering demos, customer onboarding, DR restore), use:

- `--orgSlug <slug>` — persists a slug on the new organization. Triggers a **best-effort** uniqueness pre-check via `findOneWithDecryption(Organization, { slug })` (throws `OrgSlugExistsError` on collision) and forces `failIfUserExists: true` so an existing user with the same email aborts with a clear error rather than silently reusing the foreign tenant.
- `--with-examples` — runs every enabled module's `seedExamples` after tenant creation. Opt-in here (default off) so production callers don't accidentally seed demo data.
- `--json` — emits a single JSON line on stdout with `{ tenantId, organizationId, adminUserId, adminEmail, reusedExistingUser }`. Suppresses banner/progress output and silences `console.log`/`console.info` for the duration so consumers can pipe directly into `jq`.

The lib-level option (`SetupInitialTenantOptions.orgSlug`) is available to direct callers of `setupInitialTenant`; the slug pre-check uses `findOneWithDecryption` so it remains correct if `Organization` later gains encrypted fields.

### Slug uniqueness scope (race window)

The pre-check is **race-safe within a tenant** but **advisory across tenants**, because the DB constraint on `organizations` is per-tenant:

```sql
-- packages/core/src/modules/directory/migrations/Migration20260314143323.ts
alter table "organizations" add constraint "organizations_tenant_slug_uniq" unique ("tenant_id", "slug");
```

The pre-check runs **outside** `em.transactional`, so two concurrent `mercato auth setup --orgSlug=foo` invocations creating new tenants can both pass the application-level check and both succeed at the DB level (different `tenant_id`, identical `slug`). Downstream tooling that relies on the slug as a stable cross-tenant handle should either serialize provisioning calls or add a partial unique index on `slug` alone (`where slug is not null`) in a follow-up migration; in that case the pre-check can move inside the transactional block and become a true uniqueness gate.

## Staff password sign-in events

`auth.login.success` and `auth.login.failed` retain their existing IDs. The password route adds optional `attemptId`, `occurredAt`, `ip`, and `userAgent` fields, plus resolved account IDs on failure. The attempt ID is the session ID on success and a server-generated UUID on failure. Persistent subscribers run through the events worker. Use trusted event options for scope and the tenant and attempt IDs to make retries idempotent. See [Staff login events](../../../../../apps/docs/docs/framework/events/overview.mdx#staff-login-events).

## Consent Evidence Ledger & Art. 17 Erasure

- **Entities**: `UserConsent` (`user_consents`, current-state projection with additive `document_id`, `document_kind`, `document_version`, `document_content_hash`), `ConsentEvent` (`consent_events`, append-only ledger keyed by salted pseudonym `subject_ref` — never raw `user_id`), and `ConsentSubject` (`consent_subjects`, per-`(user_id, tenant_id)` base64 32-byte `subject_salt` encrypted under `auth:consent_subject`).
- **Service**: `consentLogService` (`lib/consentLogService.ts`, DI-registered) owns all consent writes (`record` — transactional dual-write + DB-enforced `idempotency_key` deduplication + `auth.consent.granted`/`withdrawn` events) and Art. 17 erasure (`eraseConsentSubject`). Never insert bare `UserConsent` rows outside `consentLogService`.
- **Integrity hashes** (`lib/consentIntegrity.ts`): `computeConsentIntegrityHash` (v1) is frozen + `@deprecated` (`earliest-removal=0.13.0`); new projections use `v2:` (`computeConsentStateIntegrityHash`), ledger events use `cev1:` (`computeConsentEventIntegrityHash` sealing `subject_ref`, never `user_id` or `ip_address`). `verifyConsentIntegrityHash` dispatches by stored prefix and fails closed on unknown prefixes.
- **Delete vs. Art. 17 erasure**: Ordinary undoable `auth.users.delete` MUST NOT touch `user_consents`, `consent_events`, or `consent_subjects`, and MUST NOT snapshot consent data into `action_logs.command_payload`. Irreversible Art. 17 erasure runs through `consentLogService.eraseConsentSubject` or `mercato auth erase-consent-subject --user-id <uuid> --tenant-id <uuid> [--yes]`: it clears `ip_address`, stamps `anonymized_at` (leaving `cev1:` seals intact), and hard-deletes `user_consents` and `consent_subjects`.
- **Read routes**: `GET /api/auth/users/consents` (current projections + additive document snapshot fields) and `GET /api/auth/users/consents/events` (paginated history, strict tenant + organization scoping, returns an empty page after Art. 17 erasure).
