# Privacy12983 source review — round 1

**Verdict: approve for the narrow source follow-up; no actionable source findings.** Overall merge readiness remains blocked by pending gates described below.

Focus: Authorization and request-to-write dataflow. Reviewer: root863ec75d, one continuation reviewer performing three distinct substantive passes; not three fresh reviewers.

The route still authenticates server-side and requires `privacy.requests.intake` in metadata and canonical staff-context resolution. `resolvePrivacyStaffRequest` forwards the required feature into selected-organization resolution and reloads ACLs. The strict input schema already permits optional nullable UUID organization selectors, rejects a payload tenantId, and the tenant is taken from the authenticated actor.

The changed condition at requests/route.ts:95-102 removes only the extra flag requirement for an explicit JSON null. Omitted organization with All selected still fails before rate limiting/guards/service. Explicit null, including tenantScopeWide:false, must pass the following tenant-wide authority check at:104-110, and requestService.ts:641 separately asserts the actor tenant/organization scope. A restricted allowed-organization list cannot become tenant-wide merely by possessing a feature. API keys do not inherit superadmin status. Explicit concrete and foreign-tenant handling remain subject to the same service scope gate.

Traced rate limits, mutation guards, command dispatch, authoritative service checks, transactional insert, actor-scoped idempotency/advisory lock and minimized response. No bypass or new query/container loop, schema probe, cache, secret/logging surface or branch-specific error leak was introduced. The new intent check does not alter current service/guard/command implementations. Supplied route/HTTP tests cover selected vs home, null, false flag, omitted All, unauthorized and wrong-tenant selectors. No actionable source finding; autofix:none.

Reviewed exact `c726356cb492bdc81bf066e2f945c01018149a26`, base `d511691ab8dc06d9d8aa9442a3becb0ba359f75c`; narrow privacy follow-up `a8da73e3fb` plus continuation plan and the merge of ten byte-identical upstream files. This is not a full review of all eight bundle features.

Validation source: GitHub checks; same-repository MEMBER head, trusted-base instructions. Runner: hosted CI plus local read-only git/source/evidence inspection. No local test/build/install/app/database execution, source changes, GitHub writes or native approval by this reviewer. Existing native evidence was audited, not independently rerun.

| Configured gate | Result | Exact-head evidence |
|---|---|---|
| `yarn build:packages` | PASS | prepare / Build packages |
| `yarn generate` | PASS | prepare / Prepare generated modules |
| `yarn build:packages (second)` | PASS | prepare / Rebuild packages with generated files |
| `yarn i18n:check-sync` | PASS | test / Check i18n sync |
| `yarn i18n:check-values --baseline` | PASS | test / Check i18n translation debt |
| `yarn i18n:check-usage` | PASS | test / Check i18n usage |
| `yarn typecheck` | PASS | test / Checking types |
| `yarn test` | PENDING | test workflow has not completed; no local substitute |
| `yarn build:app` | PASS | prepare / Build app |

CI remains pending: current-head run50108203879 is in progress; the saved snapshot contains50 check records and no failed checks. Template parity/full integration completion and full CI still gate delivery; a pending job is neither a pass nor a failure. Human/native approval and full eight-feature qualification remain unwaived. No new UI/template/DS source was changed by this narrow fix; no separate local template or frontend gate was substituted for hosted checks.
