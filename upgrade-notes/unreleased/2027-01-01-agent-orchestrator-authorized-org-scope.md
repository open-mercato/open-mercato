---
pr: 15191
---

## Agent Orchestrator enforces authorized organization scope (#15191)

No database migration.

- `POST /api/agent_orchestrator/eval-assertions`, `POST /api/agent_orchestrator/eval-cases`, and `POST`/`GET /api/agent_orchestrator/processes` no longer fall back to raw home `auth.orgId` when no single authorized organization is selected (`om_selected_org=__all__`, denied/stale selection, or empty organization scope). Writes now fail closed with `400` (`organization_scope_required`), `403`, or `422` (`organization_selection_invalid`), and process list `afterList` projections group by each item's authorized `organization_id`.
- Shared request organization resolution in `@open-mercato/enterprise` (`agent_orchestrator/lib/requestOrganization.ts`) and custom routes (`processes/[id]`, `processes/[id]/executions`, `agents`, `agents/[id]`, `agents/[id]/run`, `agent-definitions/*`, `audit/by-instigator/[humanUserId]`, `executions/[id]`, `artifacts/file/[id]`, `runs/[id]/*`, `eval-scorers`, `pricing/*`) now fail closed on rejected organization selections (`422` with stale-cookie expiry on `GET`, `403` on feature-scope rejection), reject non-superadmin unscoped detail lookups under explicit `om_selected_org=__all__` (`400 organization_scope_required`), and preserve verified superadmin all-organizations detail reads.
- Compatibility: route URLs, HTTP methods, schemas, and ACL feature IDs are unchanged. Clients creating eval assertions, eval cases, or processes must send a concrete authorized organization selection rather than relying on an implicit home-organization fallback under `All organizations`.
