---
pr: 12644
spec: .ai/specs/enterprise/agent-orchestrator/2026-12-10-agent-cost-accounting-and-process-kpis.md
---

## Agent Orchestrator: organization-scoped model pricing overrides (#12644)

No database migration. Covered under the `agent_orchestrator` Pre-GA compatibility exemption (`2026-12-14-ao-pre-ga-exemption.md`).

- **Behaviour change.** Model pricing overrides (`POST /api/agent_orchestrator/pricing/overrides`, `DELETE /api/agent_orchestrator/pricing/overrides`) now require and persist an active `organizationId` scope and restrict retirement to `(id, tenantId, organizationId)` so an organization-scoped operator cannot overwrite or retire another organization's pricing overrides.
- **Lookup and legacy fallback.** Pricing resolution, model catalog views (`GET /api/agent_orchestrator/pricing/models`), pricing history (`GET /api/agent_orchestrator/pricing/history`), watched models, and run-cost computation scope overrides by `(tenantId, organizationId)` while preserving read fallback to legacy tenant-wide overrides (`organizationId: null`) when no organization-specific override exists. Tenant-wide legacy overrides (`organizationId: null`) can still be retired or undone by tenant super administrators (`acl.isSuperAdmin`).
- **Client / operator migration.** Ensure API clients calling pricing override create/retire endpoints pass an explicit organization scope (or act within a selected organization). Audit any existing tenant-wide (`organizationId: null`) overrides if per-organization rate isolation is desired.
