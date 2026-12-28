## 📸 UI QA evidence — PARTIAL

QA head: abd639dc1825dc689da953f9b4de43ee1fff0906

**Verdict:** ⚠️ PARTIAL — all fresh targeted checks passed; required complex coverage below remains unexercised. Evidence-only; human QA remains required.

**Verified:** `fix/issue-14400-policy-memo-globalthis` @ `abd639dc1825dc689da953f9b4de43ee1fff0906`; isolated production Next.js + disposable PostgreSQL; headless Chromium149.0.7827.55. Fresh tenant-scoped actors and disposable customer/policy fixtures.

[Report JSON](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-14403-e7fd41a8/pr-14403/report.json) · [Retained report](https://github.com/open-mercato/open-mercato/blob/qa-evidence-pr-14403-e7fd41a8/pr-14403/report.md)

| # / Priority | Route and action | Expected | Observed | Result / Evidence |
|---|---|---|---|---|
|1 / P0|Native committed TC-ENTITIES-14400: org policy API → customer API/DB → backend list/detail|Newly protected fields encrypt immediately; API/UI remain plaintext; no console/page errors|Behavior regression passed, including initial plaintext → encrypted phone/description and two policy changes.|PASS [person-en.png](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-14403-e7fd41a8/pr-14403/person-en.png)|
|2 / P0|Native committed anonymous and fresh narrow-role policy GET/POST|401 without authentication;403 without entities.definitions.manage|Both access-boundary controls passed.|PASS |
|3 / P0|API/DB: ten policy-save/read/write interleavings|Each round follows current policy and preserves untouched name/email|10/10 passed; phone/description stored as encrypted envelopes and read back as plaintext. Raw ciphertext was not retained.|PASS |
|4 / P0|API: two fresh users edit different fields with version headers|Stale write refused; other user’s description and every other unchanged response field preserved|Second user save200; stale first-user save409. Whole-record comparison excluded only description and version timestamps.|PASS |
|5 / P0|API: read disposable person from a different selected organization|No cross-organization record access|404 from home organization for the sibling-organization person. This is an organization boundary, not a tenant-B test.|PASS |
|6 / P1|Headless browser: English people list/detail; wait10 seconds on detail|Plaintext name/email/phone, no ciphertext or uncaught page error|Visible plaintext; no pageerror; ciphertext scan clear after10 seconds. Committed suite additionally asserted zero console errors.|PASS [people-en.png](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-14403-e7fd41a8/pr-14403/people-en.png)|
|7 / P1|Headless browser: Polish detail at390px|Translated layout; plaintext customer values; no horizontal overflow|Plaintext phone/description and Polish chrome; overflow check false. Some unrelated fields still show loading placeholders in this capture.|PASS [person-pl-mobile.png](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-14403-e7fd41a8/pr-14403/person-pl-mobile.png)|
|8 / P0|Fresh narrow role: policy API and direct configuration-page URL|API403 and visible permission refusal|GET403; screenshot and accessibility snapshot show Access Denied. Native test also verifies POST403.|PASS [policy-denied-en.png](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-14403-e7fd41a8/pr-14403/policy-denied-en.png)|
|9 / P0|Focused shared-policy cross-chunk Jest regression|Separate module copies share invalidation and forget behavior|3/3 tests passed at the exact reviewed head.|PASS |
|10 / P0|Tenant-B actor requests tenant-A customer/policy IDs|Cross-tenant requests refused|Not exercised: fixtures cover separate organizations in one tenant and a fresh restricted role, not a separate tenant.|PARTIAL |
|11 / P0|UI policy saves and two-user UI edit/conflict recovery|Client state, retry, focus, shortcuts and repeated submit remain correct|Not exercised: policy updates and concurrent saves used API calls. UI forms, second stale attempt, double-click and keyboard recovery were not driven.|PARTIAL |
|12 / P1|Switch selected organizations without reloading; All organizations reads/writes|UI data and new records follow selected scope|Not exercised: API selected-org boundary and initial browser session selection do not cover a live switch or All organizations.|PARTIAL |
|13 / P1|Full loading/error/empty states, repeated UI interleavings and settled Polish page|No stale error/loading state after success|Not exercised: only API interleavings repeated10 times; no injected failure/empty-state flow or fully settled Polish loading-state check.|PARTIAL |
|14 / P1|Other shared-encryption consumers and background lifecycle|Company/deal and generic consumers, CSV, dedup/email and worker paths remain coherent|Not exercised: representative runtime consumer was customer people list/detail. No CSV export, company/deal, dedup/email, separate worker/process or extended lifecycle checks.|PARTIAL |

### Validation and provenance

- Native committed regression: `OM_INTEGRATION_BUILD_CACHE_TTL_SECONDS=86400 yarn mercato test:integration TC-ENTITIES-14400 --screenshots` — **2/2 passed**,6.9m including discovery. Test bodies7.5s and772ms.
- Focused shared regression: `yarn workspace @open-mercato/shared test --runInBand --runTestsByPath src/lib/encryption/__tests__/policyMemo.cross-chunk.test.ts` — **3/3 passed**.
- Additional manual browser-provider/API/DB exploration: **5/5 groups passed**. API-only steps are identified above. Native environment ownership was checked against the exact-head checkout before use.
- Earlier author reports at1f016e/60f0dc are historical, not reused as current-head execution. Existing source approval is independent of this QA report.
- Harness corrections: a streamed page did not reach `networkidle`; the fresh exploration rerun used visible assertions and passed. A local wrapper edit during startup caused a shell error after readiness; a clean warm rerun and independent owner/listener/source checks succeeded before tests. Neither was treated as a product failure.
- Cleanup routines ran for fresh fixtures. Native teardown returned `stopped`; both owned processes exited and port41757 had no listener. No source changes or QA approval labels were applied.

### 📸 Screenshots

![English people list: disposable customer plaintext](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-14403-e7fd41a8/pr-14403/people-en.png)

![English detail after policy interleavings and stale-write refusal](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-14403-e7fd41a8/pr-14403/person-en.png)

![Polish390px detail: plaintext fields and narrow layout; loading placeholders remain](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-14403-e7fd41a8/pr-14403/person-pl-mobile.png)

![Restricted role: direct encryption-page access refused](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-14403-e7fd41a8/pr-14403/policy-denied-en.png)

### ⚠️ Not exercised

Tenant-B isolation; configuration changes through the authorized UI; two-user UI conflict/retry/keyboard/double-submit behavior; organization switching without reload and All organizations; full loading/error/empty-state recovery and ten repeated UI interleavings; fully settled Polish detail; company/deal and other shared consumers, CSV export, dedup/email and separate worker/process lifecycle. The fresh fixtures and bounded run covered the concrete regression and representative customer pages, not this full matrix. Human QA should complete these rows before sign-off.

Consumer search identified shared `maps.ts`, `tenantDataEncryptionService.ts` and `subscriber.ts` use. No new UI strings or monetary behavior is introduced; amount/decimal-comma checks are inapplicable. Existing `needs-qa` / `risk-high` gates are preserved. **PARTIAL cannot grant QA approval.**
