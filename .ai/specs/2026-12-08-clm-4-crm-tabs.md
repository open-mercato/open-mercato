# CLM 4: Contracts Tab on CRM Records

> **Status:** Draft. See spec 1 "Resolved assumptions" and the spec-specific table below
> **Package:** `@open-mercato/clm` · module id `clm` (see spec 1 A3)
> **Depends on:** [`2026-12-08-clm-1-records-and-legal-entities.md`](2026-12-08-clm-1-records-and-legal-entities.md) **must be implemented first** (data model, records list API with CRM and state filters, create page prefill, ACL). It shows the Contract States of [`2026-12-08-clm-2-files-and-lifecycle.md`](2026-12-08-clm-2-files-and-lifecycle.md); ship after spec 2 so the tab shows the full lifecycle from day one. No migration.
> **Series:** spec 4 of 4. Previous: [`2026-12-08-clm-3-import-and-search.md`](2026-12-08-clm-3-import-and-search.md).

## TLDR

**Key Points:**
- Looking at a company, a person or a deal in the CRM, a user cannot see which contracts exist for it. This spec adds a "Contracts" tab to those three detail pages through widget injection, owned by the contracts module, listing the Contract Records linked to that CRM record.
- No change to the customers module: the tab uses existing tab spot ids and the spec 1 records list API.

**Scope:**
- One injection widget registered for `detail:customers.person:tabs`, `detail:customers.company:tabs`, `detail:customers.deal:tabs`.
- Compact list (record number, title, record type, Contract State, owner, Expiration Date) with a state filter, a link to the filtered records list, and "New contract" with the CRM link prefilled.

**Concerns:**
- The tab must disappear for users without `clm.view` and must never show records of another organization.

## Resolved assumptions specific to this spec

Shared assumptions live in spec 1; A26 there is implemented here. Labels as in spec 1.

| # | Question | Chosen answer | Rationale |
|---|----------|---------------|-----------|
| D1 | Which records appear? | Every non-deleted main record linked to the CRM record in any state, newest `updatedAt` first, 20 per page with a link to the full filtered list. One row per contract: versions live inside the record (spec 1 A5) and amendments inside their parent (spec 1 A36); the list API's default `relationType=main` already excludes them. **Confirmed.** | Mirrors the list; one rule for both surfaces. |
| D2 | Columns | Record number, title, record type, Contract State (with the "In amendment", "Terminates on" and "State update pending" chips from spec 2), owner, Expiration Date. Our legal entity and value are left to the full list. **Default.** | Answers "what contracts do we have with them, in what state, who owns them, when do they end" in one glance; the tab stays narrow inside the host page. |
| D3 | State filter | A segmented filter: All (default), In preparation (`draft`, `in_review`, `in_signature`), In force (`awaiting_effective_date`, `active`), Ended (`expired`, `terminated`, `closed`, `cancelled`), sent as the `state` comma list. **Default.** | Nine states are too many for a tab; the three groups match the questions account teams ask. |

## Overview

Account teams live on the company, person and deal pages. The Contracts tab brings the records tied to that CRM record to where they already work, shows which contracts are in force and which end soon, and lets them start a new one with the link filled in.

## Problem Statement

1. From a company or deal, nobody can see whether a contract exists, which state it is in, or who owns it.
2. Starting a contract from the customer page means retyping the customer in a separate screen.

## Proposed Solution

A contracts-owned injection widget, `clm.injection.crm-contracts`, registered in `widgets/injection-table.ts` for the three v2 detail tab spots, reading `GET /api/clm/records` with the matching CRM filter and the selected state group.

### Alternatives considered

| Alternative | Why rejected |
|-------------|--------------|
| Add a section to the customers module pages | Changes another module and couples customers to contracts. Widget injection is the sanctioned extension point. |
| Response enricher adding records to customers APIs | Adds payload to every CRM read for a view only the tab needs. |
| Targeting legacy inline detail stacks | The v2 detail pages are the current hosts; `documents` uses the same spots. |
| A filter with all nine states | Too many options for a tab (D3); the full list offers it. |

## User Stories / Use Cases

- **An account executive** opens a company, filters to "In force", and sees its active contracts with owners and Expiration Dates.
- **The same user** clicks "New contract" on a deal tab; the create page opens with the deal prefilled, plus the deal's company when exactly one is linked and its primary (or only) person (spec 1 A16), our default legal entity preselected, and the record type to choose.
- **A user without contract access** sees no Contracts tab.

## Architecture

```mermaid
flowchart LR
  CRM["CRM detail pages (customers, unchanged)"] -. tab spots .-> WID["clm widget<br/>widget.client.tsx"]
  WID -->|apiCall| API["GET /api/clm/records?companyId|personId|dealId&state=…"]
  WID -->|link| CREATE["/backend/clm/records/create?companyId|personId|dealId"]
```

Takeaway: the only coupling is the existing spot ids and the records list API.

## Data Models

No changes.

## API Contracts

No new routes. The widget calls `GET /api/clm/records?companyId=…|personId=…|dealId=…&state=…&pageSize=20&sortField=updatedAt&sortDir=desc` (spec 1, `state` omitted for All) through `apiCall`, reading `id`, `recordNumber`, `title`, `recordType`, `state`, `inAmendment`, `stateSyncPending` and `pendingTermination` (spec 2), `ownerName`, `expirationDate`, `updatedAt`.

## Internationalization (i18n)

Adds under `clm.*` in all locales: `clm.crmTab.title` ("Contracts"), column labels, state group labels (`clm.crmTab.group.all|preparation|inForce|ended`), empty state ("No contracts for this company/person/deal yet", per group), "View all", "New contract", error text. State labels reuse `clm.state.*`.

## UI/UX

`widget.ts` declares the metadata (`id: 'clm.injection.crm-contracts'`, `features: ['clm.view']`, `requiredModules: ['clm', 'customers']`) and loads `widget.client.tsx` with `next/dynamic`; `context.ts` reads the host record id and kind (person, company or deal) from the injection context, as `packages/documents/src/modules/documents/widgets/injection/related-documents/{widget,context}.ts` do. Registered as `kind: 'tab'`, `groupId: 'contracts'` (a descriptive tab slug like `documents`' `related-documents`, not a module id), `groupLabel: 'clm.crmTab.title'`, icon `file-signature`, negative priority (after the host's built-in tabs), feature-gated by `clm.view`. The tab shows the D3 segmented filter and a compact table: record number and title linking to `/backend/clm/records/<id>`, record type, `StatusBadge` with the spec 1 tokens plus the spec 2 chips, owner, Expiration Date. "View all" links to `/backend/clm/records` with the matching CRM filter and state group; "New contract" (`clm.manage`) links to `/backend/clm/records/create` with the CRM id as a query parameter (spec 1 prefill; a deal also prefills its company when exactly one is linked and its primary or only person, spec 1 A16). Empty, loading and error states use `EmptyState`, `LoadingMessage`, `ErrorMessage`. No writes, so no lock headers.

### Frontend Architecture Contract

| Route / surface | Server root | Client islands | Data owner |
|-----------------|-------------|----------------|------------|
| CRM tab on person, company, deal | host page | `widgets/injection/crm-contracts/widget.client.tsx` (metadata in `widget.ts`, host id in `context.ts`) | `GET /api/clm/records` |

`"use client"` ledger: `widget.client.tsx` (filter state and data fetching in the host tab), under 300 lines, no heavy libraries. Budgets as in spec 1.

## Configuration

None.

## Migration & Compatibility

Additive: a new widget id (`clm.injection.crm-contracts`, STABLE on release) registered on existing spot ids. When the customers module is disabled the spots do not exist and the widget never renders.

## Implementation Plan

1. Injection widget and injection table for the three tab spots; state groups; prefilled create from a tab. Test: widget unit test for the feature gate, the three CRM filters and the state group mapping; TC-CLM-022.

### Integration test coverage (Playwright, `packages/clm/src/modules/clm/__integration__/`)

Self-contained as in spec 1. This spec owns TC-CLM-022.

| Id | Covers |
|----|--------|
| TC-CLM-022 | UI: the Contracts tab on person, company and deal detail pages lists linked records with record number, type, state, owner and Expiration Date; the "In force" and "Ended" groups show only matching states; deleted records, amendment records and records of another organization are excluded; the tab is hidden for a user without `clm.view`; "New contract" is hidden without `clm.manage` and opens the create page with the link and the default legal entity prefilled. |

## Edge Cases & Failure Scenarios

| Scenario | What the user sees |
|----------|-------------------|
| User has `clm.view` but not the CRM record's view feature | The host page is not reachable, so neither is the tab. |
| Records list API fails | `ErrorMessage` inside the tab; the rest of the CRM page works. |
| More than 20 records | First 20 and "View all". |
| A record's state lags its dates | The "State update pending" chip (spec 2) shows next to the state. |
| Contracts module disabled | No tab; CRM pages unchanged. |
| Linked record deleted | Disappears from the tab; undo brings it back. |
| Owner left the organization | The tab shows the owner's user name while the user record exists; a handover (spec 2) changes the owner. |

## Risks & Impact Review

### Data integrity failures

Read-only widget; no writes.

### Cascading failures and side effects

A failing tab must not break the host page: the widget catches its own errors and renders `ErrorMessage`.

### Tenant and data isolation

The list API scopes by tenant and organization and checks `clm.view`; the widget adds no data path of its own.

### Migration and deployment

None.

### Operational

One list request per tab open or filter change, at most 20 rows.

### Risk register

#### Tab visible to users without contract access
- **Scenario:** The feature gate is missed and an empty or erroring tab shows.
- **Severity:** Low
- **Affected area:** CRM detail pages.
- **Mitigation:** Feature-gated registration and API-side check; TC-CLM-022.
- **Residual risk:** None known.

#### Stale state shown on the account view
- **Scenario:** The date job has not run and an expired contract shows as Active in the tab.
- **Severity:** Low
- **Affected area:** CRM detail pages.
- **Mitigation:** "State update pending" chip from `stateSyncPending` (spec 2).
- **Residual risk:** The state group filter uses the stored state until the job or a save catches up.

## Final Compliance Report — 2026-12-09

### AGENTS.md files reviewed
- `AGENTS.md` (root), `packages/core/AGENTS.md` (Widgets, Widget Injection), `packages/ui/AGENTS.md`, `packages/core/src/modules/customers/AGENTS.md`, `.ai/qa/AGENTS.md`, `packages/documents` (injection table precedent).

### Compliance matrix

| Rule source | Rule | Status | Notes |
|-------------|------|--------|-------|
| root AGENTS.md | Cross-module UI through widget injection only | Compliant | No customers change. |
| root AGENTS.md | `apiCall`, no raw `fetch` | Compliant | |
| root AGENTS.md | No hard-coded strings | Compliant | |
| root AGENTS.md | Integration tests ship with the feature | Compliant | TC-CLM-022. |
| DS rules | Shared states, semantic status tokens | Compliant | |

### Internal consistency check

| Check | Status | Notes |
|-------|--------|-------|
| API contracts match UI/UX | Pass | Uses spec 1 list fields and spec 2 `stateSyncPending`. |
| Risks cover all write operations | Pass | No writes. |

### Non-compliant items

None. Decisions marked "Default" (D2, D3) are open to change.

### Verdict

Approved for implementation after spec 1 (and spec 2 for the full lifecycle display).

## Changelog

### 2026-12-09
- Specification, spec 4 of 4.
