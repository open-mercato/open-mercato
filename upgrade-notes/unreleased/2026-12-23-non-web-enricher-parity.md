---
spec: .ai/specs/2026-12-23-enricher-presence-guard.md
---

## Non-web (CLI, MCP, and worker) processes now register response enrichers for CRUD-read parity and presence invalidation (#14136)

No database migration required for this change.

`loadBootstrapDataWithActiveEsbuild` (`@open-mercato/shared/lib/bootstrap/dynamicLoader`) now loads `enrichers.generated.ts` alongside `command-interceptors.generated.ts` and `interceptors.generated.ts` during non-web process bootstrap (`bootstrapFromAppRoot`).

- **Automatic cross-process presence invalidation:** Worker, scheduler, and CLI/MCP processes now populate the process-wide `watchedTables` registry so the global MikroORM `enricherPresenceSubscriber` invalidates cached `ResponseEnricher.presenceGuard` keys immediately after commit when those processes write to guarded tables.
- **Intentional non-web CRUD-read enricher parity:** In-process CRUD reads executed inside CLI, MCP, or worker contexts (for example API-backed AI tools or workflow `CALL_OPEN_MERCATO` calls) now execute matching registered response enrichers and include additive `_<module>` namespaces (`_wms`, `_integrations`, `_carrier`, etc.) just like HTTP API requests. On empty `(tenantId, organizationId)` scopes, enrichers declaring `presenceGuard` short-circuit with zero enricher DB queries.
- **Action for downstream consumers:** No migration required for standard callers. Custom CLI, MCP, or worker scripts that assert strict key equality on in-process CRUD responses should expect the same additive `_<module>` fields and `_meta.enrichedBy` metadata returned by HTTP CRUD routes.
