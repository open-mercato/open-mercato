---
title: "Latest-per-parent lookups use a lateral top-1 probe"
modules: ["customers","core"]
areas: ["module-data","architecture"]
topics: ["performance","postgres-jit","query-plans","partial-indexes","read-models"]
---

# Latest-per-parent lookups use a lateral top-1 probe

**Context**: CRM interaction recency (#7700) reads the newest completed call, email or meeting for each person, company or deal on a list page. The first loader grouped the visible interactions by parent and took `max(occurred_at)`. On population A of `interaction-recency.benchmark.pg.test.ts` (100 parents × 1,000 interactions, 100,000 rows in one organization) one page of 100 parents planned at about 506k cost units. PostgreSQL's defaults (`jit_above_cost` 100k, inline/optimize above 500k) compiled that plan on every request, and JIT alone took about 320 ms. The p95 reached 336 ms against a 150 ms budget, although execution itself was a few milliseconds.

**Problem and rules**:

- `GROUP BY parent` + `MAX(...)` over a visibility-filtered join estimates every matching row, so the planner cost grows with tenant history, not page size. Once the estimate passes `jit_above_cost`, every call pays compilation, even when an index makes execution cheap.
- For "latest X per parent", bind the page's parent ids (and their organization ids) through `unnest(...)` and `INNER JOIN LATERAL` a subquery that applies the same scope and visibility predicates, ends in `ORDER BY occurred_at DESC LIMIT 1`, and lines up with a partial index on `(tenant_id, organization_id, parent_id, occurred_at desc)`. The same benchmark planned at about 1.9k and returned in p95 2.9 ms, with one statement per page.
- Keep every access predicate inside the lateral subquery (tenant, organization, soft delete, record-access predicate, email visibility). Hoisting them to the outer query changes which row is "latest".
- When a field-policy or query validator lists the clauses a query may use, declare `sort` for the lateral `ORDER BY`. Without it the validator rejects the rewrite.
- Prove the rewrite twice: an equivalence test against the aggregate form on seeded data, and `EXPLAIN` cost plus a latency benchmark. A latency test without the plan cost hides JIT as noise.
