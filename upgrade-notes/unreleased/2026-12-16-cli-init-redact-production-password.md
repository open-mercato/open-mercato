---
spec: .ai/specs/2026-11-06-production-bootstrap-credentials.md
---

## Production init summary redacts the superadmin password (#10217)

With `NODE_ENV=production`, `mercato init` now displays a translated "as provided" marker instead of the superadmin password. Keep the credential supplied through `--password` or `OM_INIT_SUPERADMIN_PASSWORD`; scripts must no longer retrieve it from production stdout. Initialization, password requirements, flags, and configuration are unchanged. Non-production summaries and generated admin/employee password display remain unchanged.

Previous production init output may persist in container or aggregated logs. Rotate any exposed superadmin password and restrict or expire retained log copies according to your deployment policy. No database migration or automatic credential rotation is performed.
