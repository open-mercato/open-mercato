# CRM advanced-filter SQL counts (#12231)

The pagination repair in #12218 removes four warm SQL statements per request in this handler-integration fixture. All 24 baseline/fixed page comparisons returned identical ordered IDs and totals. These are actual PostgreSQL statement counts, not query-engine dispatch counts or latency measurements.

## Revisions and dataset

- Baseline: `a9780c057ac54d1396e75c2facab682845ed22eb` (parent of the repair).
- Fixed: `afbd7db7eff1d1236f3bcfcfdc5dfe9de489dc73` (merged #12218).
- PostgreSQL 17 Alpine image digest: `postgres@sha256:266d3c257594e195b309ae9d1805e54c788f1d7b375f56bf6c367aac6c917e7b`.
- Identical suite and fixture definitions copied into isolated source archives at both revisions. Both runs used the same installed third-party dependencies and real source mappings for first-party packages. Each run created and stopped its own PostgreSQL container.
- Each resource has 108 deterministic records, IDs and timestamps. Pages 1–3 contain 50/50/8 ordinary matches, or 50/50/5 encrypted-exclusion matches; page 4 is empty and retains the correct total.
- The ordinary advanced tree is `status is open`. The encrypted tree is `primary_email does_not_contain Daniel` for People/Companies and `title does_not_contain Daniel` for Deals. The encrypted case retains 105 Omega-token records and excludes a Daniel-token record, an unindexed encrypted value, and an encrypted value with only another organization's token evidence.

## Measured SQL

Each value below was identical across all three measured requests after one warm-up request for that route/scenario/page. Page size is 50. Counts include every PostgreSQL client statement submitted during the handler, including table/column probes. Schema creation, fixture insertion, warm-up and teardown are outside the measured window.

| Resource | Advanced tree | Pages 1, 2, 3: baseline → fixed | Empty page 4: baseline → fixed | Total |
|---|---|---|---|---|
| People | Ordinary | 8 → 4 | 6 → 2 | 108 |
| People | Encrypted exclusion | 8 → 4 | 6 → 2 | 105 |
| Companies | Ordinary | 7 → 3 | 6 → 2 | 108 |
| Companies | Encrypted exclusion | 7 → 3 | 6 → 2 | 105 |
| Deals | Ordinary | 9 → 5 | 6 → 2 | 108 |
| Deals | Encrypted exclusion | 9 → 5 | 6 → 2 | 105 |

The baseline's preliminary ID scan traverses two 100-row batches before the page query. Removing those two page/count pairs explains the four-statement reduction. Remaining request statements include real list decoration and association queries; an empty page avoids those reads.

The current implementation-branch rerun measures 4 statements for populated Company pages because the newer route also reads `customer_company_relationship_types`. That later decoration is outside the historical repair comparison; the exact historical counts above remain 7 → 3. People and Deals current-branch counts match the fixed revision.

The [machine-readable report](2026-12-12-crm-advanced-filter-sql.json) records every sample's counts by table and a SHA-256 digest of each page's ordered IDs. Both revisions pass the same deterministic expected-ID and total assertions.

## Reproduce

The executable suite is `packages/core/src/modules/customers/api/__tests__/advanced-filter-sql.pg.test.ts`. With the repository's normal dependencies/workspaces prepared and a local Docker daemon:

```bash
OM_PG_INTEGRATION=1 OM_CRM_SQL_REPORT=/tmp/crm-sql.json yarn workspace @open-mercato/core test --runInBand --runTestsByPath src/modules/customers/api/__tests__/advanced-filter-sql.pg.test.ts
```

Run the identical test file at each revision above (it is a harness overlay, not part of those historical commits), retaining each output JSON. Compare `resource`, `scenario`, `page`, `ids` and `total` before comparing statement samples. Normal Jest runs omit the opt-in PostgreSQL suite. Container credentials are generated per run and are never included in the report.

## Measurement boundaries

The production exported GET handlers, real MikroORM entities/schema, HybridQueryEngine with BasicQueryEngine fallback, native SQL, legacy-format search-token storage, filter compilation, list transformation and decoration execute unchanged. The harness supplies authentication, a fixed organization scope, permissive role-feature answers, a DI resolver and encrypted-field metadata. It uses synthetic ciphertext-shaped values and real scoped search tokens; it does not measure KMS transport or an encryption/decryption round trip.

These are handler-integration SQL counts, not full HTTP/dispatcher, authentication/RBAC-query, policy-loading, network or end-user latency measurements. No full-app SQL or latency claim follows from them. Warm cache state is shared within each resource's ordered request sequence and reset by a fresh process/database for each revision. The three historical-revision tests and three current-branch tests all passed; all owned containers were stopped by teardown.
