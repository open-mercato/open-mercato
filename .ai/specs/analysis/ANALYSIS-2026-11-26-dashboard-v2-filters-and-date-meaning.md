# Pre-Implementation Analysis: Dashboard v2: Filters, Date Meaning and the Block Assistant

Spec: [`../2026-11-26-dashboard-v2-filters-and-date-meaning.md`](../2026-11-26-dashboard-v2-filters-and-date-meaning.md). Analysed 2026-11-26 against the working tree of `feat/dashboard-v2-analytics-home`.

## Executive Summary

The spec is additive on every contract surface and can be implemented, but the code check found that it adds a request member the route already has: the date field is chosen by the caller today through `dateRange.field`. Three more points need a spec edit before phase 1 (owner label lookup scope, where the resolver code lives, silent skipping of unknown fields). None of them changes what the user gets. Recommendation: apply the four edits, then start phase 1.

## Backward Compatibility

### Violations Found

| # | Surface | Issue | Severity | Proposed Fix |
|---|---------|-------|----------|-------------|
| 1 | Type definitions (2) | Adding methods to the `AnalyticsRegistry` interface would break any module that registers its own implementation under the `analyticsRegistry` DI key | Warning | Do not extend the interface. Put declaration validation and filter resolution in pure functions that take the registry (`lib/declaredFilters.ts`) |

Checked and clean:

| # | Surface | Result |
|---|---------|--------|
| 1 | Auto-discovery conventions | `analytics.ts` export shape unchanged; optional members only |
| 2 | Types | `AnalyticsEntityConfig`, `AnalyticsLabelResolverConfig`, `DashboardLayoutItem`, layout preset and preferences get optional members. `DashboardWidgetModule`, `DashboardWidgetComponentProps`, `DashboardWidgetMetadata` and the render context are untouched |
| 3 | Function signatures | `useWidgetData()` keeps its signature; the returned fetcher keeps `(request) => Promise<response>` |
| 4 | Import paths | No file moved |
| 5 | Event IDs | None added or changed |
| 6 | Widget spot IDs | None |
| 7 | API routes | Two routes added; existing routes gain optional request members and new response members |
| 8 | Database schema | One index added in phase 4; no column or table change |
| 9 | DI names | None |
| 10 | ACL feature IDs | `dashboards.blocks.assist` added; none renamed |
| 11 | Notification types | None |
| 12 | CLI commands | None |
| 13 | Generated files | No export name change; `yarn generate` picks up the new route files |

### Missing BC Section

Present ("Migration & Compatibility").

## Spec Completeness

### Missing Sections

None. All required sections are present, including integration coverage per phase and the compliance report.

### Incomplete Sections

| Section | Gap | Recommendation |
|---------|-----|---------------|
| Architecture, Data request | `dateField` duplicates the existing `dateRange.field`, which the caller already sets on every date-ranged request (`WidgetDataRequest.dateRange.field`, `buildWhereClause`) | Remove `dateField` and `appliedDateField` from the request and response. The block's date choice sets `dateRange.field` in the client merge; the block header reads the field it sent |
| Architecture, Catalog | The label resolver adds `organization_id = ANY(scope)` to its lookup (`resolveGroupLabels`). `users` rows belong to one organization or none, so owners from another organization of the tenant would get no label | Add optional `tenantScoped?: boolean` to `AnalyticsLabelResolverConfig`; the users resolver sets it and the lookup then scopes by tenant only |
| Architecture, Data request | Today an unmapped `dateRange.field` and an unmapped raw filter field are skipped without an error, so a typo returns unfiltered numbers | Keep the existing behaviour for `filters` and `dateRange.field` (changing it would break callers). State that `fieldFilters` is strict (400) and that the client offers only declared dates |
| Architecture, Data request | Group order and limit are applied in SQL (`ORDER BY value DESC NULLS LAST LIMIT n`) and again in the encrypted group path | State that `groupBy.sort` changes both places and that label order needs resolved labels, so `by: 'label'` sorts after label resolution within the fetched groups (limit 100) |
| Testing | TC-DASH-024 tests `dateField` | Retarget to `dateRange.field` with a declared second date (deals `expectedCloseAt`) |

## AGENTS.md Compliance

### Violations

None found. Notes for the implementer:

| Rule | Location | Note |
|------|----------|------|
| Routes export `openApi` and per-method `metadata` | `filter-values`, `blocks/assist` | Follow `api/analytics/custom-metric/ai/route.ts` |
| Custom write routes use mutation guards | both new routes | Read only; no guard wiring needed |
| ACL features in `setup.ts` | phase 5 | Add to `employee`; run `yarn mercato auth sync-role-acls` |
| No one-letter names, no inline comments, explicit sort comparators | all phases | The core guard `explicit-sort-comparators` failed on this branch once already |
| Template sync for app i18n | phases 2, 3, 5 | `yarn template:sync:fix` |
| Ask before `yarn db:migrate` | phase 4 | Ship migration and snapshot only |

## Risk Assessment

### High Risks

| Risk | Impact | Mitigation |
|------|--------|-----------|
| Mixed scope numbers on one view | Readers add narrowed and unnarrowed blocks | D6 mark; covered by TC-DB2-020 |
| `via` subquery reads another module's table | Tenant or feature leak if scoped wrongly | Target scope fields as bound parameters, target features required, TC-DASH-018 |
| Personal data in the model prompt | Names leave the server | Tokens; unit test on the model input |

### Medium Risks

| Risk | Impact | Mitigation |
|------|--------|-----------|
| Large uncommitted tree on this branch (about 200 files) | Phase 1 edits land on files that already carry unreviewed changes (`widgetDataService.ts`, routes) | Keep phase 1 to new files plus small additive edits; run the dashboards and analytics unit suites before and after |
| The client merge changes every request of every block | A regression would hit all 13 shared-path blocks | The merge is a no-op when there are no view filters and no block query; pinned by a unit test |
| Cache key growth | More distinct requests, more entries | 120 s TTL and the cache service's LRU cap bound it |

### Low Risks

| Risk | Impact | Mitigation |
|------|--------|-----------|
| Third-party `analytics.ts` with invalid declarations | Entry dropped with a warning | By design; nothing else changes for that entity |
| Existing integration specs TC-DASH-010 to 012 | Share the filter schema | Schema members are added, not changed; rerun those specs in phase 1 |

## Gap Analysis

### Critical Gaps (Block Implementation)

- None.

### Important Gaps (Should Address)

- Redundant `dateField` member: remove before coding phase 1.
- Owner label lookup scope: add `tenantScoped` before coding phase 1.
- Resolver placement: pure functions, not interface methods.
- `groupBy.sort` by label: define it as a sort after label resolution.

### Nice-to-Have Gaps

- A provider availability flag on an existing read route would let the assistant button hide up front; the spec's "learn from the first reply" works without it.
- `filter-values` could reuse the batch runner's feature check helper (`resolveEntityFeatureAccess`) to stay identical to the data route.

## Remediation Plan

### Before Implementation (Must Do)

1. Drop `dateField` and `appliedDateField` from the spec's request, response, layout merge description, API contracts and tests; route the block's date through `dateRange.field`.
2. Add `tenantScoped` to the label resolver config and use it for the users resolver.
3. State that declaration validation and filter resolution are pure functions and that `AnalyticsRegistry` is not extended.
4. Define `groupBy.sort` for both SQL paths and for label order.

### During Implementation (Add to Spec)

1. Record the exact i18n keys per phase in the changelog as they are added.
2. Record the dashboard chunk size before and after phases 2, 3 and 5.

### Post-Implementation (Follow Up)

1. Filter contract for blocks with their own endpoints.
2. Dates that depend on the CRM field consolidation.

## Recommendation

Needs spec updates first (four small edits, no change to scope or behaviour), then ready to implement phase 1.
