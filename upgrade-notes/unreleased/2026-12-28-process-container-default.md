---
spec: .ai/specs/2026-11-18-process-root-request-scopes.md
---

## Reuse audited DI registrations by default

When both `OM_PROCESS_CONTAINER_ROOT` and `OM_REQUEST_CONTAINER_MEMO` are absent, compatible apps now initialize registrations once per process generation. Each caller keeps its own EntityManager and scoped services. Unmarked registrars, custom event buses and DI overrides still trigger the legacy builder.

Older copies of `.env.example` explicitly set `OM_PROCESS_CONTAINER_ROOT=off`. Remove that line to adopt the default. If you also set the older memo alias, its value applies when the primary flag is absent. Restart web, worker and CLI processes after changing their environment.

For rollback, set `OM_PROCESS_CONTAINER_ROOT=off` and restart. This takes precedence over the alias. The legacy `OM_BOOTSTRAP_CACHE` option only applies when process-root reuse is switched off.
