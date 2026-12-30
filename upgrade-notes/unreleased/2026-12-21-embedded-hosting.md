---
spec: .ai/specs/2026-12-21-embedded-hosting.md
---

## Embedded hosting: base path, one-time login tokens, embedded layout, hard tenant purge

**Database** — new `login_tokens` table (auth module migration
`Migration20261221120000_auth_login_tokens`). Run `yarn db:migrate`. The table stores only token
hashes. No existing table changes.

**ACL** — two new features: `auth.login_tokens.issue` (granted to `superadmin` by default) and
`directory.tenants.purge` (already covered by the super-admin `directory.tenants.*` grant for
interactive super-admin sessions). Run `yarn mercato auth sync-role-acls` on existing tenants.
Non-super-admin API keys require an explicit `auth.login_tokens.issue` grant by name, and all API
keys require an explicit `directory.tenants.purge` grant by name (wildcards such as `auth.*`,
`directory.tenants.*`, or `*` do not count); `POST /api/auth/login-tokens` refuses interactive
non-super-admin callers.

**Operators** — every feature is off by default, so no action is needed to keep current behavior.
- `OM_BASE_PATH` (build time) serves the app under a prefix such as `/app`.
- `OM_LOGIN_TOKENS_ENABLED`, `OM_LOGIN_TOKEN_TTL_SECONDS` and `OM_LOGIN_TOKEN_MAX_TTL_SECONDS`
  control one-time staff login tokens.
- `OM_TENANT_PURGE_API_ENABLED` exposes `POST /api/directory/tenants/purge`. The
  `mercato directory purge-tenant` CLI is always available.

**Module authors** — when `OM_BASE_PATH` is set, a raw URL handed to `window.location`,
`EventSource`, a `Location` header or a non-patched `fetch` must go through `withBasePath` from
`@open-mercato/shared/lib/url/basePath`. `apiCall` and `apiFetch`, Next `<Link>`, `router.*` and
server `redirect()` already add the prefix. `AppShell` has a new optional `embedded` prop. The
directory CLI module now exports two commands instead of one.

The new events are `auth.login_token.issued`, `auth.login_token.exchanged` and
`directory.tenant.purged`. See [Embedded hosting](../../apps/docs/docs/deployment/embedded-hosting.mdx).
