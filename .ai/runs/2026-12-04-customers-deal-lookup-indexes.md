# Execution plan: customers deal lookup indexes

Refs: #11485 (part 1 of 2), closes #10945

## Goal

Add the two partial indexes that let PostgreSQL answer the deal-scoped interaction lookups and the deals-map located-address lookup from an index instead of a table scan.

## Scope

- `customer_interactions_deal_idx` on `customer_interactions (tenant_id, organization_id, deal_id) where deleted_at is null`. Serves `fetchOpenInteractionCounts` (`data/enrichers.ts`, the `customers.deal-pipeline-state` enricher) and the deal-scoped interaction list (`api/interactions/route.ts`).
- `customer_addresses_located_idx` on `customer_addresses (tenant_id, organization_id, entity_id) where latitude is not null and longitude is not null`. Serves `fetchLocatedDealIds` / `fetchLocatedContactIds` (`lib/dealsMapLocatedDeals.ts`).
- Entity `@Index` declarations, one hand-written non-transactional migration building both indexes `concurrently` (drop-if-exists first so a retried build replaces an INVALID stub), snapshot update, and a guard in `packages/core/src/__tests__/hot-path-indexes.test.ts`.

Index definitions are the ones measured on the tier M dataset in the #11485 comments (interaction count/list from ~150 ms to under 0.1 ms; located deals ~3x faster).

## Non-goals

- The stuck-deal lookup rewrite (`lib/stuckDeals.ts` and its four callers) ships as a separate PR.
- No query or behavior change; no change to any API response.

## Risks

- Concurrent index builds cannot run inside a transaction; the migration opts out with `isTransactional() => false`, matching existing precedent (`Migration20261122040100_customers.ts`).
- Index names must not collide with existing ones (checked against the customers snapshot).

## Implementation Plan

### Phase 1: Indexes

1. Declare both indexes on the entities.
2. Add the concurrent migration and update the customers snapshot.
3. Pin the three declaration sites in the hot-path index guard test.

## Progress

PR: #11683

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Indexes

- [x] 1.1 Declare both indexes on the entities — 35e564f465
- [x] 1.2 Add the concurrent migration and update the customers snapshot — 35e564f465
- [x] 1.3 Pin the declaration sites in the hot-path index guard test — 35e564f465

### Phase 2: Review follow-up

- [x] 2.1 Exclude deal-less interactions from the deal index and add a PostgreSQL migration test — 6b8e0f53fe
