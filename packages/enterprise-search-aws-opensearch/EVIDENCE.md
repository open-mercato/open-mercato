# AWS OpenSearch qualification

Package version `0.11.0`.

| Profile | Status | Live date / protected runner | Live results and cleanup |
| --- | --- | --- | --- |
| Managed Domain, IAM SigV4 (`es`), per-tenant index | Unverified | Pending | No live run |
| Managed Domain, basic auth, per-tenant index | Unverified | Pending | No live run |
| Serverless Search collection, IAM SigV4 (`aoss`), per-tenant index | Unverified | Pending | No live run |

No profile is in the supported production matrix. Promotion requires owner-approved non-production evidence of real TLS and authentication, credential refresh for IAM, fixed custom-field mappings, PIT pagination beyond 10,000 records, scoped purge, isolation across two tenants and organizations, and cleanup. For Serverless, verify PIT create/search/delete and conditional bulk delete in the intended Search collection generation. For Managed, verify signed PIT creation, refresh behavior and least-privilege access using the real domain endpoint.

Local preflight on 2026-12-14 used OpenSearch 2.19.3 with synthetic data on loopback. The suite exercised the SDK transport against the container as well as mocked Managed and Serverless request handling. All 13 checks passed (12 mocked and 1 container), with zero failures or skips. Both synthetic indexes were deleted by the container test. Cloud credentials and production endpoints were absent.
