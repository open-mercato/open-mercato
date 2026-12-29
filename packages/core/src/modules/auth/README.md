# Auth Module

Features:
- Public login page at `/login`.
- Admin page at `/backend/auth`.
- API endpoint `POST /api/auth/login`.
- CLI:
  - `mercato auth add-user --email <e> --password <p> --organizationId <id> [--roles r1,r2]`
  - `mercato auth seed-roles`
  - `mercato auth add-org --name <org>`
  - `mercato auth setup --orgName <org> --email <e> --password <p> [--roles superadmin,admin] [--skip-password-policy]`
  - `mercato auth sync-role-acls [--tenant <tenantId>] [--no-superadmin] [--if-changed] [--concurrency <n>]` — re-applies each enabled module's `defaultRoleFeatures` (staff roles) **and** `defaultCustomerRoleFeatures` (customer/portal roles) to existing tenants. Idempotent and additive (existing custom features are preserved; no role or ACL row is created). Pass `--if-changed` (used by container boot scripts) to skip without scanning tenants when the SHA-256 fingerprint of enabled modules' default role features and the staff/portal role watermark match the last completed global sync; omit `--if-changed` or pass `--tenant` to force a sync. Multi-tenant runs process tenants in a bounded worker pool (`--concurrency <n>`, default `8`, clamped `1..16`, `1` with `--tenant`) with isolated `EntityManager` forks and invalidate caches for tenants whose ACL rows changed or whose sync failed. The portal half is skipped in deployments without the `customer_accounts` module.

DB entities used (defined in root schema):
- `users` with: `email`, `password_hash`, `is_confirmed`, `last_login_at`, `organization_id`, timestamps.
- `roles` (name unique) and `user_roles` junction.

Notes:
- Passwords are hashed through `passwordHasher` (bcrypt by default, opt-in Argon2id via `OM_PASSWORD_HASH`).
- Session management will be added later; login redirects to `/backend` on success.
