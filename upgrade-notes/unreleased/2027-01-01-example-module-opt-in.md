---
spec: .ai/specs/2026-08-17-reference-example-module-docs.md
---

## Example pages and customer sync now require opt-in in the monorepo (#15215)

Rebuilding the monorepo app with the default settings removes the Example
sidebar group, its routes and widgets, and the sample customer sync adapter.
Existing demo tables and records stay in the database. Standalone app
registrations are unchanged.

If you rely on these demos, set `OM_ENABLE_EXAMPLE_MODULE=true` before
`yarn generate` and keep it set for builds, migrations and runtime. For the
production Docker image, rebuild with `--build-arg OM_ENABLE_EXAMPLE_MODULE=true`.
Changing only the running container environment cannot add generated routes.
Run `yarn db:migrate` when enabling the module for the first time.
The integration runner enables the demos automatically.
