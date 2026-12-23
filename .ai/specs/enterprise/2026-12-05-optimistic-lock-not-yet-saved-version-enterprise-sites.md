# Optimistic Locking — Reserved "Version Zero": Enterprise Sites

**Scope:** Enterprise
**Status:** Draft
**Tracking issue:** [#11705](https://github.com/open-mercato/open-mercato/issues/11705)
**Parent spec:** `.ai/specs/2026-12-05-optimistic-lock-not-yet-saved-version.md` (OSS contract, conditions a–h, API Contracts, per-site test set)

## TLDR

Enterprise upsert sites opt in to the reserved "version zero" token under the OSS spec's contract. This note only lists the enterprise sites and their per-site work; the contract, helpers and tests are defined in the parent spec.

## Affected sites (confirmed 2026-12-05 on `origin/main` `cd4e63f1f0`)

Columns as in the parent spec's site table.

| Site | Server today | Missing + token | Unique key on natural key | Violation → 409 body | Work before opt-in | Phase |
|------|--------------|-----------------|---------------------------|----------------------|--------------------|-------|
| agent_orchestrator (enterprise) — `packages/enterprise/.../api/agents/[id]/settings/route.ts:53-91`, `commands/traceCapture.ts:136-143`, `commands/otelExport.ts:214-221` | existing only / `current` null | proceeds | ✅ `agent_settings_org_agent_uq`; `module_configs_scoped_unique` | ❌ 500 | translate; clients `backend/agents/[id]/page.tsx:150,191`, `backend/settings/trace-capture/page.tsx:196`, `backend/settings/otel-export/page.tsx:180` | 2 |

## Implementation

One enterprise PR, after the parent spec's Phase 1 has shipped the shared helpers. It meets conditions c, e, f and h for each listed endpoint and ships the parent spec's per-site test set.

## Changelog

### 2026-12-05
- Split out of the OSS spec so enterprise scope stays in `.ai/specs/enterprise/`.
