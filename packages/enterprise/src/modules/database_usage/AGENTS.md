# Database Usage Module — Agent Guidelines

Enterprise module (`database_usage`, enabled by `OM_ENABLE_ENTERPRISE_MODULES=true`). Read-only, installation-wide PostgreSQL storage and estimated-row dashboard at Settings → System → Database Usage, plus read-only retention guidance contributed by owning modules. Spec: `.ai/specs/enterprise/2026-11-30-enterprise-database-usage.md`; docs: `apps/docs/docs/enterprise/database-usage.mdx`.

## Always

- Keep the module read-only: no deletes, rotation, vacuum or writes. Rotation stays in the module that owns the data.
- Authorize every page/API/MCP path through `lib/authorization.ts` (active human installation superadmin with unrestricted org scope + `database_usage.view`/`.refresh`) before touching the catalog or the snapshot cache. API keys and MCP tools additionally need `database_usage.automation` on both the key and its bound superadmin; unbound or organization-restricted keys stay denied. Spec: `.ai/specs/enterprise/2026-12-02-database-usage-maintenance-api-mcp.md`.
- Keep `Cache-Control: private, no-store` on every `/api/database_usage/*` response.
- Keep catalog work inside the bounded read-only transaction in `lib/collector.ts` (statement/lock timeouts, 2,000-relation cap). Row counts are estimates; never add `COUNT(*)`.
- Attribute relations only through the generated entity-ownership registry (`getOrmEntityOwnership`); never hard-code module/table maps.
- Keep client components route-local, translated (`en/de/es/pl/ko`), and within the bundle budget recorded in the spec.

## Retention provider contract (cross-module)

Owning modules publish guidance by registering a provider; this module only resolves and displays it (`lib/retentionResolver.ts`).

- Contract: `@open-mercato/shared/lib/db/retentionProvider` — `databaseUsageRetentionProviderKey(moduleId)` → DI key `databaseUsageRetentionProvider:<moduleId>`, `ModuleRetentionPolicyProvider`, `ModuleRetentionPolicyDescriptor`. STABLE contract surface (`BACKWARD_COMPATIBILITY.md` §§ 4, 9): additive changes only.
- Register in the owning module's `di.ts` with `asValue(createXRetentionProvider())`; references: `core` `audit_logs/di.ts`, `auth/di.ts`, `customer_accounts/di.ts`. Never register a provider for another module's entities.
- The resolver soft-resolves with `tryResolve` (absent → `unsupported`; construction or `resolvePolicy` error → `unavailable` + `reportTelemetryError`), skips shared/unattributed and disabled modules, rejects provider/descriptor `moduleId` or `canonicalEntityId` mismatches, keeps only i18n keys plus sanitized primitive params (≤ 8 guidance keys / rules), and drops any `operatorRoute` that is not an internal `/backend/...` path.
- Descriptor text MUST be i18n keys shipped in the owning module's locale files; never prose, secrets or tenant data in params. `resolvePolicy` must be cheap and side-effect free.
- Never add a dashboard action that triggers another module's rotation, and never import the owning module from here — the dependency points only from providers to `@open-mercato/shared`.

## Validation Commands

```bash
yarn workspace @open-mercato/enterprise test src/modules/database_usage
yarn workspace @open-mercato/enterprise typecheck
yarn lint:ds packages/enterprise/src/modules/database_usage
```

Integration specs: `__integration__/TC-DBUSAGE-001.spec.ts`, `TC-DBUSAGE-002.spec.ts` (Enterprise build required).
