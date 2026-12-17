# AO: tenant-wide settings require tenant-wide authority; atomic settings writes

Source doc: `.ai/cezar/artifacts/e255eedf-f6d5-4012-af3f-ce282e57c8b2/ao-post-cleanup-audit.md` (findings E4, E6, E7; local audit report, not committed)

## Goal

An admin whose grants cover only some organizations of a tenant can no longer change Agent Orchestrator settings that apply to the whole tenant, and the remaining settings writes are atomic and go through commands.

## Scope

- New helper `lib/access/tenantWideAuthority.ts`: the required features must be granted in every live organization of the tenant (or the principal is unrestricted / super admin), via `rbacService.resolveFeatureOrganizationAccess`. Fails closed.
- Route check (403) + command check (defense in depth) + undo `authorizeReplay` check for: auto-approval, trace capture, OTel export settings, web search, pricing overrides (create + retire).
- Each GET returns `canWrite`; the models catalog returns `canWriteOverrides`.
- Web search: write moves into an undoable command `agent_orchestrator.webSearchSettings.update`; merge happens inside `mutateScopedRecord` (lock + version check + write in one transaction); a failed stored read fails the save; audit snapshots, undo payload and redo input carry no secret values; undo keeps the live secrets and refuses (409) when the save changed a secret.
- Pricing override retire: optimistic lock on the row's `updated_at`, checked under a row lock; UI sends `updatedAt`.
- Agent settings PUT and discrepancy review: lock check + write inside one transaction with a row lock.
- UI: read-only state (disabled inputs + notice) on the five settings pages when `canWrite` is false; i18n in all locales.
- Upgrade note fragment.

## Non-goals

- Per-organization settings; where settings are stored.
- `api/otel-export/test`: it sends a synthetic span to the caller organization's destination and records it in that organization's ledger; no tenant-wide state changes, so it keeps organization-level authority.
- Watched models and the pricing sync (per-organization / global, not tenant settings).
- Races in dispose/projection/eval (PR A), encryption/KPI (PR B), indexes/docs (PR D).

## Implementation Plan

### Phase 1: Tenant-wide authority

1.1 Add `hasTenantWideFeatures` helper + unit tests.
1.2 Auto-approval, trace capture, OTel export: route + command + replay checks, `canWrite` on GET; update unit tests.
1.3 Pricing overrides: route + commands, `canWriteOverrides` on the catalog GET.

### Phase 2: Atomic writes

2.1 Web search settings command (atomic merge, redacted audit/undo/redo, failed read fails the save); route uses the command.
2.2 Pricing override retire optimistic lock under row lock; history returns `updatedAt`.
2.3 Agent settings PUT and discrepancy review: check + write in one transaction with a row lock.

### Phase 3: UI, docs, integration tests

3.1 Read-only UI state on the five settings pages + i18n.
3.2 Integration tests (org-limited admin vs tenant-wide admin vs super admin) + upgrade note.

## Risks

- `resolveFeatureOrganizationAccess` treats roles with explicit organization lists strictly: an admin whose role lists every current organization by id loses write access as soon as a new organization is created. Intended (fail closed); documented in the upgrade note.
- Web search undo semantics change: undo restores policy, guardrails and non-secret adapter options; it refuses when the save changed a credential.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Tenant-wide authority

- [x] 1.1 Add hasTenantWideFeatures helper + unit tests — 90137a488aa
- [x] 1.2 Auto-approval, trace capture, OTel export checks and canWrite — 90137a488aa
- [x] 1.3 Pricing overrides checks and canWriteOverrides — 3024adf8216

### Phase 2: Atomic writes

- [x] 2.1 Web search settings command — 89248fcdef9
- [x] 2.2 Pricing override retire optimistic lock — 3024adf8216
- [x] 2.3 Agent settings and discrepancy review atomic check+write — 6f488a5e8fe

### Phase 3: UI, docs, integration tests

- [x] 3.1 Read-only UI state + i18n — 42af7887a1c
- [x] 3.2 Integration tests + upgrade note — 48863d75433
