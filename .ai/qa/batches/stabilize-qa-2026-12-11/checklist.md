QA batch 2026-12-11, cut on demand from `main`. No PR merges into this branch; only the stabilizer pushes fixes onto it.

| | |
|---|---|
| Stabilizer | `patzick` |
| Base | `main` @ 79a8183447373a1be62094e42160e6a9af53dacd |
| Range under QA | `2c4b6b821a..79a8183447`: 289 PRs. C3 source 3: no green/ tag on origin; previous batch 11667 (stabilize/qa-2026-12-04) was cut at 2c4b6b821a4027f9a461c34f8784113635e1cae8 and merged into main as 7bb304556331efa17e14270c123a611d8a8690f3 without a green tag, so the range starts at its cut base and excludes 11667 itself. |
| Batch record | `.ai/runs/2026-12-11-qa-batch.md` |

Range: 2c4b6b821a4027f9a461c34f8784113635e1cae8..79a8183447373a1be62094e42160e6a9af53dacd

## 🧪 What QA covers

| Part | PRs |
|---|---|
| ⚠️ Must test | 93 |
| 🔍 Spot check | 14 |
| Optional | 0 |
| Covered by human QA | 0 |
| Covered by automatic QA | 41 |
| CI + smoke only | 141 |

- **By area:** tooling / docs 53 · apps 34 · agent_orchestrator 17 · shared 17 · customers 14 · Dockerfile 10 · ai_assistant 8 · core 8 · query_index 7 · auth 6 · cli 6 · example 6 · telemetry 6 · entities 5 · scripts 5 · search 5 · create-app 4 · package.json 4 · ui 4 · wms 4 · catalog 3 · customer_accounts 3 · queue-provider-bullmq 3 · attachments 2 · audit_logs 2 · checkout 2 · communication_channels 2 · configs 2 · customer_groups 2 · docker 2 · enterprise-queue-sqs 2 · events 2 · search-token-provider-postgres 2 · .devcontainer 1 · .husky 1 · availability 1 · business_rules 1 · cache 1 · cache-provider-jsonfile 1 · cache-redis-protocol 1 · cart 1 · channel_discord 1 · channel_gmail 1 · channel_imap 1 · channel_ms365 1 · currencies 1 · dashboards 1 · data_exit 1 · data_sync 1 · database_usage 1 · design_system 1 · devices 1 · directory 1 · docker-compose.fullapp.dev.yml 1 · docker-compose.fullapp.yml 1 · documents 1 · enterprise 1 · enterprise-cache-provider-google-memorystore 1 · enterprise-queue-gcp-pubsub 1 · eslint.config.mjs 1 · feature_toggles 1 · forms 1 · notifications 1 · progress 1 · queue 1 · sales 1 · security 1 · shipping_carriers 1 · storage_s3 1 · workflows 1
- **By type:** fix 161 · feat 46 · docs 36 · perf 17 · refactor 12 · test 12 · chore 2 · security 2 · documentation 1

**Top risks:**

- #9438 agent_orchestrator: fix(web-search): prevent masked keys following changed URLs (9118)
- #9878 ui: fix(ui): fail closed on injected widget ACL gating outside backend chrome
- #10585 customers: fix(api): authorize organization targets in scoped payloads (10338)
- #11279 apps: fix(core): use declared view grants for Tasks and dashboard analytics
- #11307 auth: fix(ui): isolate ordinary CrudForm mutation headers (11095)
- #11360 queue-provider-bullmq: fix(queue): encrypt persisted job payloads (10178)
- #11510 apps: feat(security): multi-factor authentication for the customer portal (enterprise)
- #11582 example: feat(encryption): KMS-unavailable policy Phase 1 — dual-key read
- #11636 directory: fix(release): restore v0.10 scope and integration checks
- #11716 channel_imap: fix(channel-imap): ingest mail received between connect and the first poll (11707)

**Migrations** (the smoke must show them applied): #10005, #10141, #10266, #10405, #11237, #11683, #11790, #11868, #11876, #11884, #11906, #11916, #11937, #11938, #11973.

**Order.** Smoke first, then the must-test PRs top to bottom (areas with high-risk PRs first; inside an area high risk → high priority), then spot checks. There are 93 must-test PRs: split them across QA sessions on this batch and list each session in the record file.

## ⛔ Open blockers from earlier batches

- none

## ⚠️ Must test (93)

👤 marks PRs that carry `needs-human-qa`.

**agent_orchestrator**

- [ ] 👤 #9438 fix(web-search): prevent masked keys following changed URLs (9118) — risk high · priority high · issues #9118 · [QA steps](https://github.com/open-mercato/open-mercato/pull/9438#issuecomment-7053175643)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Saving a web-search adapter with a changed URL now rejects unchanged-secret placeholders before unmasking, encryption, persistence or cache invalidation. Administrators must re-enter or remove every masked credential when retargeting. Unch…
  - First step: Fixtures: create an isolated tenant, organization, and manager user (agentorchestrator.agents.view, agentorchestrator.agents.manage); delete all fixtures and the tenant's moduleconfigs websearch row in finally.
- [ ] 👤 #12243 fix(agents): isolate run admission by signed principal — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/12243#issuecomment-7607757756) (4×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Use an audience- and signature-verified agent principal to select the run admission quota when a trusted client address is unavailable. Keep the trusted-IP counter and the shared fallback for requests without a verified principal. Check th…
  - First step: P0 → Send invalid and wrong-audience credentials, then an anonymous request without a trusted address. → Credentials are denied and share the endpoint fallback budget; requests beyond the budget receive 429. →
- [ ] #12166 fix(web-search): let adapter switches and selects return to their default (11737) — risk high · priority medium · issues #11737 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12166#issuecomment-7613611207)
  - Why: labelled qa-batch-check
  - What changed: On Settings → Web search, an adapter switch with no stored value looked off even when it was on (Firecrawl Include content), and toggling it on and off to "undo" saved an explicit false. Select options had no way back once picked. The caus…
- [ ] 👤 #12214 fix(agentorchestrator): retrieve document sections the agent is permitted to read — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12214#issuecomment-7600653005)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Agent Orchestrator's ContextResolver (readRetrievalSource in packages/enterprise/src/modules/agentorchestrator/lib/context/retrievalSource.ts) previously called searchService.search(...) without passing viewer. Because SearchService.filter…
  - First step: Fixtures: create an opted-in attachment partition (extractDocumentStructure: true, indexDocumentSections: true), upload and extract one library attachment and one private document-owned attachment, and create scoped roles/users (an attachm…
- [ ] 👤 #12215 fix(agentorchestrator): reduce financial false positives and add PL/DE/ES prompt-injection patterns — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12215#issuecomment-7601184611)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Untrusted business emails and claim attachments mentioning ordinary financial terms (e.g., "Proszę o refund za fakturę…", "Please approve my return", "Please delete my account") previously triggered tooldirective (score 3 → block) because…
- [ ] 👤 #12235 feat(agentorchestrator): add full side-by-side diff to RunCompareDialog — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12235#issuecomment-7615315287)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Extends Agent Orchestrator run comparison into a full side-by-side diff across both input and output sides:
- [ ] 👤 #12209 fix(agentorchestrator): fix regression dashboard dataset filter, multi-trial trace links, and arbitrary run compare — risk medium · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12209#issuecomment-7603559799) (2×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes three usability issues in the Agent Orchestrator Regression Dashboard (EvalRegressionSection.tsx, /backend/eval-runs/compare, and compareSuiteRuns.ts):
  - First step: 1 / P0 → Instruction 1a (unauthorized role): Open /backend/eval-runs/compare?base=…&head=… and probe /compare + /trend APIs as employee@acme.com (no agentorchestrator.eval.manage) → Access is denied (API 403) and no run details are display…
- [ ] #11745 fix(web-search): show full adapter names on narrow screens (11738) — risk low · priority low · issues #11738 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11745#issuecomment-7436725353)
  - Why: labelled qa-batch-check
  - What changed: On Settings → Web search at phone widths, the adapter id was a truncate span sharing one non-wrapping line with the status badge or "Configuration required" text, so the name was the only thing that could shrink and got cut to a letter or…

**ui**

- [ ] 👤 #9878 fix(ui): fail closed on injected widget ACL gating outside backend chrome — risk high · priority high · issues #9743 · [QA steps](https://github.com/open-mercato/open-mercato/pull/9878#issuecomment-7506871649) (2×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: A portal-only authenticated buyer could not submit a comment on a warranty claim: the staff-only enterprise recordlocks widget's onBeforeSave handler ran on the portal's comment mutation, called the staff-only /api/recordlocks/validate end…
  - First step: P0 → A portal-only buyer opens its own claim and submits a comment, attachment mutation, and submit/withdraw lifecycle through the UI. → The intended portal request succeeds; no staff /api/recordlocks/ request or false conflict blocks it.…
- [ ] #12115 fix(ui): preserve focus in portaled form fields (12077) — risk medium · priority medium · issues #12077 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12115#issuecomment-7582510149)
  - Why: labelled qa-batch-check
  - What changed: Deferred CrudForm autofocus could move focus from an active parent-company search back to Display name. The search lives in a body portal, so the existing DOM-containment guard did not recognize it as part of the form. React focus capture…

**customers**

- [ ] 👤 #10585 fix(api): authorize organization targets in scoped payloads (10338) — risk high · priority high · issues #10338 · steps: PR description
  - Why: QA approval is stale or its tested head is unverified
  - What changed: Apply the existing organization access policy to explicit targets in scoped API payloads and parsed command input. Confirm that the target organization belongs to the effective tenant. Check both the sales document-kind and number-edit per…
  - First step: Local package builds, generation, translation checks, type checking, template parity, and production app build passed.
- [ ] 👤 #10533 feat(customers): support list filters in deals aggregate (8385) — risk high · priority medium · issues #8385 · [QA steps](https://github.com/open-mercato/open-mercato/pull/10533#issuecomment-7600564414) (1×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Accept the deals list's URL-encoded advanced filter tree and needsAttention in GET /api/customers/deals/aggregate. Apply the existing list predicates to the authorized tenant and organization scope. Attention uses each organization's stuck…
  - First step: P0 → Create fixture deals with independently calculated amounts, nested advanced and registered custom-field filters; request both /api/customers/deals and /api/customers/deals/aggregate with identical criteria. Combine Needs attention, as…
- [ ] 👤 #11868 feat(customers): CRM company types (7700) — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/11868#issuecomment-7591119323) (1×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Sales teams can classify a company with one or more company types: customer account, partner, reseller, supplier, competitor or investor. They can see and filter by those types in the companies list, and admins can edit the list of types p…
  - First step: P0: two users edit one company: stale save must conflict without losing unrelated fields; tenant/organization outsiders and viewers must be refused on direct writes. Exercise assignment delete, undo and redo.
- [ ] 👤 #10408 fix(customers): reuse interaction decryption keys per page (6082) — risk high · priority low · issues #6082 · [QA steps](https://github.com/open-mercato/open-mercato/pull/10408#issuecomment-7403768889)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: The customers interactions list resolves each encrypted field’s key once per result page. Each organization’s overlay still uses its own encryption map, including pages containing both a parent and a descendant. The route skips the map loo…

**apps**

- [ ] 👤 #11279 fix(core): use declared view grants for Tasks and dashboard analytics — risk high · priority high · issues #11192 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11279#issuecomment-7561141836) (2×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Roles configured with individual view grants can load Tasks and dashboard analytics. The legacy todos reader uses customers.interactions.view, and product analytics uses catalog.products.view. Customer analytics can aggregate people and co…
  - First step: P0 → Create tenant-bound primary, legacy-only, missing-grant and sibling-org users/API keys; read todos and canonical interactions. → Primary grant admits both readers; legacy admits todos only; missing/wrong-scope reads are denied without…
- [ ] 👤 #11510 feat(security): multi-factor authentication for the customer portal (enterprise) — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/11510#issuecomment-7490073377) (5×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Customer portal users could only sign in with a single factor. This PR implements Release 1 of the merged spec (9439). With the enterprise security module enabled: portal users can enrol TOTP, passkeys and recovery codes on a new portal Se…
  - First step: 1 / P0 → BUG-01 (11724): Open /{orgSlug}/portal/dashboard as customer enrolled only in a disallowed method (totp) under a passkey-only portal policy with 7-day grace → Grace notice banner renders despite enrolled: true because compliant: f…
- [ ] #11816 fix(encryption): hide unreadable back-office values (11657) — risk high · priority high · issues #11657 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11816#issuecomment-7483293818)
  - Why: labelled qa-batch-check
  - What changed: Keep unreadable customer, deal, and identity labels out of dashboard responses. Read-only display fields return null with meta.degraded, and the dashboard shows a translated notice alongside readable results. Keep staff sign-in and older s…
- [ ] 👤 #11817 feat(encryption): KMS-unavailable policy Phase 3d — release notes, D68 capability check, live QA — risk high · priority high · issues #11704 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11817#issuecomment-7475430699)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Last part of Phase 3. 11800 (3a), 11799 (3b) and 11803 (3c) are merged into main; this PR targets main and its diff shows only 3d.
- [ ] 👤 #11870 fix(starter): give the encryption preflight a configurable five-minute budget (11815) — risk high · priority high · issues #11815 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11870#issuecomment-7478572024) (2×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: One time budget, default 5 minutes, sets all three limits: statement timeout = budget, client query timeout = budget + 5 s, process kill = budget + 10 s. New optional OMENCRYPTIONPREFLIGHTTIMEOUTMS (1000-3600000). An invalid value refuses…
  - First step: 1 / P0 → Start with the original encryption configuration, then repeat against the same fixture with a different key (TENANTDATAENCRYPTIONFALLBACKKEY). → Correct keys allow setup. Wrong keys stop setup with exit 78 before migrations. → Ori…
- [ ] #11915 feat(search): add declarative search field policies, plaintext ILIKE bypasses, and keyed HMAC token hashing API — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/11915#issuecomment-7514013317)
  - Why: labelled qa-batch-check
  - What changed: Implements Phase 1 only (non-breaking prep, zero DB schema changes, zero reindex) of the compact searchtokens storage & keyed HMAC architecture.
- [ ] 👤 #11916 feat(search): compact keyed HMAC searchtokens schema, online shadow cutover, and rekey CLI (11831) — risk high · priority high · 🗄 migration · issues #11831 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11916#issuecomment-7543483693)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Implements Phase 2 of 11831 (stacked on PR 1 11915, feat/search-tokens-prep-and-hmac), migrating searchtokens to a compact alignment-ordered schema with keyed 64-bit HMAC hashes, online zero-downtime shadow-table cutover, and per-tenant ke…
  - First step: Reviewed HEAD: 013753297f6e101cbb774465e64e62a8414bed65 (branch feat/search-tokens-compact-schema-and-reindex, base main)
- [ ] 👤 #11931 perf(backoffice): reuse auth and locales during the first render — risk high · priority high · issues #11927 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11931#issuecomment-7518960725) (3×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: The root layout, staff layout and protected pages reuse the verified staff session within one React server render. The layouts share a successful configuration lookup for the verified tenant even when the locale resolver was registered by…
  - First step: P0 → Sign in through the UI as synthetic staff; complete a fresh enterprise MFA enrollment/challenge, then open a permitted and a denied protected backend route. → Pending MFA grants no protected content; completion grants only allowed fea…
- [ ] 👤 #12028 fix(security): act in the dispatcher-authorized organization in custom handlers (12014) — risk high · priority high · issues #12014 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: A staff user whose role grants a feature only in organization B could use that feature against records of their home organization A (or the reverse). The API dispatcher checks a route's requireFeatures in the selected organization (or the…
  - First step: npx tsc --noEmit -p tsconfig.json: exit 0.
- [ ] 👤 #12135 fix(ai-assistant): default MCP mutation mode to approval in production — risk high · priority high · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Previously, when OMMCPMUTATIONMODE was unset, resolveMcpExposureConfig (packages/ai-assistant/src/modules/aiassistant/lib/mcp-exposure.ts) unconditionally fell back to direct even under NODEENV=production, and the production full-app Docke…
  - First step: yarn build:packages (x2): PASS (82/82)
- [ ] 👤 #12234 fix(agentorchestrator,aiassistant): default tool ACL to intersect, MCP mutations to approval, and warn on broad MCP key — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/12234#issuecomment-7615796946)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Agent Orchestrator and MCP servers previously shipped with permissive defaults: OMAGENTTOOLACLMODE defaulted to caller everywhere, an agent with a declared principal silently fell back to caller/superadmin permissions when ctx.runAs was un…
- [ ] 👤 #4306 feat(cli): mercato theme init — safe-token brand theming with WCAG validation (DS DX item 3) — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/4306#issuecomment-7464806465)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Implements .ai/specs/2026-07-05-ds-theming-and-brand-customization.md (DS DX roadmap item 3): a safe, validated brand-theming path for adopters.
- [ ] 👤 #9717 perf(shared): preserve caller isolation for request memo flag (2977) — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/9717#issuecomment-7065357072)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes the caller-isolation review for 2977 by replacing the unsafe shared request container with a compatibility alias to the audited process DI root already included in 9628.
  - First step: EntityManager isolation review: removed the unsafe shared initialized-request-container path. OMREQUESTCONTAINERMEMO aliases the safe root only when OMPROCESSCONTAINERROOT is unset; explicit process-root values win. Every caller receives s…
- [ ] 👤 #9978 feat(shared): Money and Currency value objects with MoneyColumns persistence — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/9978#issuecomment-7518856555)
  - Why: QA approval is stale or its tested head is unverified
  - What changed: Implements the spec Money and Currency value objects (spec PR 7795), on top of the decimal toolkit from 7324.
- [ ] 👤 #11280 feat(wms): support standalone inventory and optional Sales fulfillment — risk high · priority medium · issues #5260 · steps: PR description
  - Why: QA approval is stale or its tested head is unverified
  - What changed: wms-inventory enables Catalog and WMS for warehouse setup, receiving, stock, and reservations. It runs with Sales and Customers disabled. wmssales handles Sales order assignment, stock reservation on confirmation, and release on cancellati…
  - First step: Local full gate at 1184a67846 (Node 24.22.3, local runner): yarn build:packages, yarn generate, yarn build:packages, yarn i18n:check-sync, yarn i18n:check-values --baseline, yarn i18n:check-usage, yarn typecheck, node scripts/check-depreca…
- [ ] 👤 #11515 feat(dataexit): Enterprise Data Exit Kit — scoped tenant/organization export — risk high · priority medium · issues #10671 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11515#issuecomment-7465944830) (6×P0)
  - Why: QA approval is stale or its tested head is unverified
  - What changed: Adds the Enterprise Data Exit Kit (dataexit), specified in 10669. An authorized administrator (superadmin by default) can export all data of one organization or a whole tenant as standalone ZIP archives: Formats and modes: data is written…
  - First step: P0 → Own fixtures: create two tenants, parent/child/sibling organizations and separate restricted users/roles; inspect options and create/estimate/list/detail/action/download APIs. → Only the target scope is accessible; direct forbidden re…
- [ ] #11770 fix(telemetry): report browser errors through reportTelemetryError (11741) — risk high · priority medium · issues #11741 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11770#issuecomment-7442952845) (3×P0)
  - Why: labelled qa-batch-check
  - What changed: Client call sites now use reportTelemetryError with the same arguments: the "use client" files (including both ClientBootstrap.tsx copies), the browser-only helpers activityRefresh.ts and transferClient.ts, and the list-page / detail-page…
  - First step: 1 / P0 → TELEMETRYBROWSERENABLED=true. New browser context, staff signed in through the API (no earlier page load), GET /api/sales/settings/quote-validity aborted, cold load of /backend/config/sales → Error code sent to the trace endpoint…
- [ ] 👤 #11794 fix(search): look up one full-word token per query word (11484) — risk high · priority medium · issues #11484 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Search by searchtokens now looks up one hash per query word (the full word) instead of every prefix of it. Searching Lina used to send the hashes of lin and lina; lin is the start of every linkedin… URL, so the lookup read about 200k posti…
  - First step: New unit tests: Lina sends one hash; repeated words are deduped; multi-word global queries require every word (HAVING threshold = word count); an explicit ratio still applies per word; a property test over a corpus and 25 queries shows the…
- [ ] 👤 #11883 fix(customeraccounts): revalidate invitation company scope (2252) — risk high · priority medium · issues #2252, #11918 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11883#issuecomment-7487681539)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Invitation creation already checks company scope. Acceptance now rechecks a stored company link in the invitation's tenant and organization before consuming the token or creating the account. This protects pending invitations created befor…
- [ ] 👤 #11885 feat(dataexit): GDPR subject export with per-module dry run and custom-field identifier lookup — risk high · priority medium · issues #10673 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11885#issuecomment-7523741295) (6×P0)
  - Why: merged with an unresolved failed QA verdict
  - What changed: Implements GDPR subject export (Art. 15 Right of Access / Art. 20 Data Portability) inside Enterprise dataexit, establishing the additive OSS privacy.ts data-class contract, root module privacy handlers, custom-field identifier resolution,…
  - First step: P0 → Subject workbench: match an email and encrypted national-id custom field using self-created CRM/portal fixtures. → Masked candidates match the intended people and selected scope only. →
- [ ] 👤 #11933 feat(redis): optional global Redis key prefix (REDISKEYPREFIX) — risk high · priority medium · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Implements the spec from 11925. Environments that share one Redis (staging + prod on one ElastiCache, preview apps) currently collide: a worker in one environment can consume another environment's jobs and run them against the wrong databa…
  - First step: Unit tests per subsystem (unset = unchanged keys/options; set = prefixed), plus Redis-backed two-prefix tests (QUEUETESTREDISURL) proving a generic queue, the event bus and scheduler-execution stay isolated on one Redis — run locally again…
- [ ] 👤 #11935 feat(db): optional database read replicas, global and per module — risk high · priority medium · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Operators on managed PostgreSQL (Aurora, RDS, Cloud SQL) cannot move read load off the primary: every query uses the single DATABASEURL pool. This implements spec 11924 and adds per-module replicas, which the PR owner asked for.
  - First step: Full gate, local mode (no Docker on the host):
- [ ] #12001 feat(dev): calmer dev splash with complete error states, demo accounts on login — risk high · priority medium · steps: PR description
  - Why: QA approval is stale or its tested head is unverified
  - What changed: First-run DX for local development:
  - First step: node --test scripts/tests/dev-splash-.test.mjs
- [ ] 👤 #12005 refactor(release): split UPGRADENOTES into fragments and versioned archives — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12005#issuecomment-7593167705)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Replaces direct per-PR edits to UPGRADENOTES.md with per-PR fragment files under upgrade-notes/unreleased/ and permanent contract-change records under upgrade-notes/compatibility-records/, eliminating merge conflicts across parallel PRs an…
  - First step: scripts/check-upgrade-notes-fragments.mjs:87,114 — validateFragmentDirectory checks /^\s+\S/m.test(body) without skipping fenced code blocks; low-impact in practice since fragments start with a real heading, and easy to harden later if eve…
- [ ] 👤 #10570 fix(communicationchannels): report OAuth state readiness (6252) — risk high · priority low · issues #6252 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Gmail's integration health check reports unavailable OAuth state configuration after validating the OAuth client. The health check and state-cookie code share the existing secret selection. The selector returns only the source name. The OA…
  - First step: Gmail unit suite passed (130 tests). Focused core OAuth and threading suites passed (245 tests).
- [ ] 👤 #12051 feat(app): compact cookie notice pill with settings panel — risk medium · priority low · [QA steps](https://github.com/open-mercato/open-mercato/pull/12051#issuecomment-7566828356)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Replaces the wide cookie bar with a compact, centered pill: a short line of text and three icon buttons (settings, dismiss, accept).

**auth**

- [ ] 👤 #11307 fix(ui): isolate ordinary CrudForm mutation headers (11095) — risk high · priority high · issues #11095 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11307#issuecomment-7471089418) (3×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Ordinary CrudForm hosts can opt into request-local submit and delete clients. Each client captures its own widget headers and optimistic-lock version. A child write binds its own version, including when a callback retries that write. The c…
  - First step: P0 → Create a disposable role. On /backend/roles/ /edit, rename it, change one ACL permission and save. Inspect requests while opening unrelated Version History requests. → Role PUT uses the loaded role version; ACL PUT uses its own versio…
- [ ] 👤 #11793 fix(encryption): create a Vault key for new tenants on Vault+fallback installs (regression from 11616) — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/11793#issuecomment-7447342702)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Tracking plan: .ai/runs/2026-12-05-vault-key-new-tenants-fallback.md Status: complete
- [ ] 👤 #11884 feat(backups): Enterprise admin-panel backups with scheduling, live progress, verify and resume — risk high · priority medium · 🗄 migration · issues #10672 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11884#issuecomment-7510612480) (6×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Implements the Enterprise-only instance-level Admin-Panel Backups module (Settings → System → Backups) inside packages/enterprise/src/modules/backups/ on top of the shipped 9333 resumable encrypted backup engine and CLI:
  - First step: P0 → A non-installation-superadmin requests each /api/backups/ route directly and tries both backup worker targets through the generic scheduler. → Every unauthorized call is refused; hiding menu/targets alone is insufficient. Module-owned…
- [ ] #12245 feat(auth): clarify the password length limit — risk low · priority low · issues #12227 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12245#issuecomment-7608356542) (1×P0)
  - Why: labelled qa-batch-check
  - What changed: The existing password hint describes how many characters fit using examples and explains why accented letters and emoji can reduce the maximum. All five Auth locales, the shared Auth fallback, and the Enterprise Security fallback use the c…
  - First step: P0 → Submit a password over the existing UTF-8 byte limit, then a valid replacement using the current password. → The oversized value remains rejected, the valid change succeeds, and the expected fresh-sign-in flow remains intact. Fixtures…

**queue-provider-bullmq**

- [ ] 👤 #11360 fix(queue): encrypt persisted job payloads (10178) — risk high · priority high · issues #10178 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11360#issuecomment-7445818048) (4×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Both queue strategies can seal job payloads with a dedicated AES-256-GCM key. Persistent events and inbound webhook jobs use the shared storage boundary. Workers decode sealed and legacy jobs into the same handler payload. The queue retain…
  - First step: P0 → Enqueue legacy work, upgrade every reader in read-only mode, then enable writes on one producer and enqueue sealed work. → Both formats deliver the original handler data. New sealed records keep only the documented routing fields read…

**example**

- [ ] 👤 #11582 feat(encryption): KMS-unavailable policy Phase 1 — dual-key read — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/11582#issuecomment-7419778444)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Implements Phase 1 (Dual-key read) of the tenant-encryption KMS-unavailable policy. When Vault was down and values were sealed with the env fallback key, readers can now open them after Vault recovers. They also stop treating "no key avail…
- [ ] 👤 #11886 fix(security): enforce server-side authorization and execution boundaries — risk high · priority high · issues #7828, #9147, #10597, #10600, #10607, #10608, #10610, #10611, #10613, #10616, #10617, #10618, #10619, #10622, #10685, #10691 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Enforce workflow editing and transition authority, make start validation read-only, bound nested workflows, preserve the structure of rule request bodies, and limit browser milestone events to metadata. Enforce permissions on linked record…
  - First step: Targeted regressions cover permission and scope enforcement, authorized operations, provider refusal, and concurrency guards. Re-ran the four suites identified by the initial full sweep on the final head (47 tests passed).
- [ ] 👤 #10405 feat(customers): support internal CRM activities — risk high · priority medium · 🗄 migration · issues #5935 · [QA steps](https://github.com/open-mercato/open-mercato/pull/10405#issuecomment-7092234204) (1×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Calendar and Tasks can use native, scoped non-email activities without creating placeholder CRM records. Staff can attach or clear the primary CRM link on the same activity. The API preserves a separate deal link when the request changes o…
  - First step: P0 → Use two distinct scoped users to perform stale edit/delete and test a narrow role. → Conflicts preserve the other user’s fields; unauthorized actions are refused; email activities cannot become parentless. →
- [ ] 👤 #11802 refactor(example): stop importing customers code in example modules — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/11802#issuecomment-7515295807) (3×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: example and examplecustomerssync ship in every scaffolded app, and both imported customers internals, so an app could not compile without CRM. After this change neither module imports anything from modules/customers in production code (Pha…
  - First step: P0 → Two tenants/organizations: query /api/example-customers-sync/mappings for owned and foreign mappings with narrow-role users → Own mappings retain the existing interaction/customer response shape; foreign records are not disclosed and…
- [ ] #10795 fix(example): localize portal dashboard widgets — risk medium · priority low · issues #10268 · steps: none written, see what changed
  - Why: labelled qa-batch-check
  - What changed: Fixes 10268.

**directory**

- [ ] 👤 #11636 fix(release): restore v0.10 scope and integration checks — risk high · priority high · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Backport of 11600 to main.

**channel_discord**

- [ ] 👤 #11790 fix(communication-channels): store each mailbox channel's credentials in its own row (11702) — risk high · priority high · 🗄 migration · issues #11702 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11790#issuecomment-7448328276)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: A user who connected a second IMAP or Gmail mailbox overwrote the first mailbox's credentials: integrationcredentials held one row per (integration, user), and both channels referenced it. The first channel then polled and sent with the se…

**docker-compose.fullapp.yml**

- [ ] 👤 #11803 feat(encryption): KMS-unavailable Phase 3c — strict write resolver for Vault-configured KMS — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/11803#issuecomment-7473786025)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Merge after 11799 (3b); 11800 (3a) is already in main. Kept up to date with main by merge commits (no rebase). Merge order of the train: 11799 → this PR → 11817.

**entities**

- [ ] 👤 #11818 fix(encryption): complete tenant and system key rotation (11662) — risk high · priority high · issues #11662 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11818#issuecomment-7480742662)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Rotate stock mapped rows, including both layers of integration credentials. Stale stock map entries are handled explicitly and unknown mappings still fail closed. Re-seal standalone custom-field values, tenant AI/MCP session secrets, and w…
- [ ] 👤 #10904 fix(sales): expose custom fields for shipment items and payment allocations — risk high · priority medium · issues #8068 · [QA steps](https://github.com/open-mercato/open-mercato/pull/10904#issuecomment-7506977554)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: salesshipmentitem and salespaymentallocation are registered as custom entities in sales/ce.ts, but the nested items[] schema on shipmentCreateSchema and the nested allocations[] schema on paymentCreateSchema never accepted a customFields p…
- [ ] #11949 perf(export): skip repeated counts on export continuations (11946) — risk high · priority medium · issues #11946 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11949#issuecomment-7516262795)
  - Why: QA approval is stale or its tested head is unverified
  - What changed: Large filtered exports use the same scoped count on every page. Generic CRUD and custom-entity exports now use an internal rows-only continuation when a built-in engine can page in SQL. Page one supplies the existing count and metadata, an…

**attachments**

- [ ] 👤 #11860 fix(sync-excel): honor configured private upload storage (11664) — risk high · priority high · issues #11664 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Excel uploads use the configured private attachment driver, and the upload record links to the attachment within the same transaction. If the driver cannot be resolved, the upload fails before writing bytes. The worker opens the exact uplo…
  - First step: 161 focused tests across 14 suites passed, covering configured-driver writes and reads, unavailable-driver refusal, authenticated owner scope, legacy files, and stream cleanup.
- [ ] 👤 #7975 fix(attachments): preserve files on independent strict storage failures — risk high · priority medium · issues #7941 · [QA steps](https://github.com/open-mercato/open-mercato/pull/7975#issuecomment-7552994226)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Strict attachment-storage rejection reaches independent callers as the typed, redacted storage error. Warranty portal deletion validates before metadata or thumbnail changes, preserves shared bytes, and removes final-reference bytes after…

**customer_accounts**

- [ ] 👤 #11876 fix(customeraccounts): provision default roles per organization — risk high · priority high · 🗄 migration · issues #7620 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11876#issuecomment-7614700947) (2×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Provision Portal Admin, Buyer and Viewer for each organization. Signup resolves its default within the validated tenant and organization. It provisions the built-ins if signup arrives before the organization setup event. Provisioning is tr…
  - First step: P0 → In a disposable tenant with organizations A and B, create B through the staff UI and verify its customer roles. Sign up and verify a new customer through B's portal, including a signup before the organization setup hook runs if the en…
- [ ] #11907 perf(queryindex): use tokenizeStrictQuery for searchtokens query lookups — risk medium · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/11907#issuecomment-7502194100) (1×P0)
  - Why: labelled qa-batch-check
  - What changed: Query-time searchtokens lookups in HybridQueryEngine, BasicQueryEngine, not-ilike.ts, and customeraccounts admin user search previously called tokenizeText, which expands every query word into all its prefixes (e.g. lin + lina for Lina, or…
  - First step: P0 Search customer users as a scoped admin using an email from an organization outside their scope. No out-of-scope user should appear. Verify that staff without the customer user feature cannot use the list API.
- [ ] #9167 fix(customeraccounts): avoid false cancellation success after invitation acceptance — risk low · priority low · issues #9035 · [QA steps](https://github.com/open-mercato/open-mercato/pull/9167#issuecomment-7541184256)
  - Why: labelled qa-batch-check
  - What changed: The admin invitation cancel endpoint (DELETE /api/customeraccounts/admin/users-invite?id= , added in 8212) intentionally returns a neutral { ok: true } response even when the cancel request becomes a safe no-op — e.g. the invitation was al…

**Dockerfile**

- [ ] 👤 #11938 refactor(core): move the eCommerce modules into their own packages — risk high · priority high · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/11938#issuecomment-7550760839) (2×P0)
  - Why: QA approval is stale or its tested head is unverified
  - What changed: cart, promotions, ecommerce, customergroups, availability and assistedselling move out of `@open-mercato/core` into six workspace packages: `@open-mercato/cart`, `@open-mercato/promotions`, `@open-mercato/ecommerce`, `@open-mercato/custome…
  - First step: P0 → Upgrade an existing disposable commerce tenant, enable the six package-backed modules and generate registries; check migrations and entity registrations. → Existing IDs/data and migration history remain intact; each entity/migration r…
- [ ] 👤 #11937 feat(encryption): Enterprise cloud KMS drivers and OSS OpenBao driver (9344) — risk high · priority medium · 🗄 migration · issues #9344 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11937#issuecomment-7514966263)
  - Why: QA approval is stale or its tested head is unverified
  - What changed: Operators running Open Mercato with tenant/system data encryption can now choose between all five first-party KMS drivers instead of being limited to Vault or a static env key:
- [ ] 👤 #11963 feat(attachments): pluggable document OCR providers — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/11963#issuecomment-7530288853) (6×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Implements pluggable server-only document OCR providers per 11894 and 11962:
  - First step: P0 → Use isolated deployment selections: default OpenAI, off, on-host provider, invalid provider and Enterprise provider with Enterprise disabled. → Disclosure and actual processing agree; invalid/unavailable/disabled providers never silen…
- [ ] 👤 #11973 feat(enterprise/backups): pluggable backup storage providers (Cloudflare R2, GCS, Azure Blob, SSH/SFTP) for UI & CLI — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/11973#issuecomment-7523826831) (5×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Implements .ai/specs/enterprise/2026-12-08-pluggable-backup-storage-providers.md (Refs 11945; builds on merged PR 11884) — introducing a versioned, switchable Backup Storage Provider system across Admin-panel Backups, queue workers, and th…
  - First step: 1 / P0 → Stage a multi-chunk remote download while free disk crosses the reserve → Stop before reserve consumption and remove partial staging files → Not exercised — execution restricted. →
- [ ] 👤 #12074 feat(search): extract PostgreSQL search-token provider package — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12074#issuecomment-7565306017)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Extracts Mercato's runtime PostgreSQL searchtokens engine (covering compactv2, legacyv1withshadow, and legacyv1 storage modes from 11916) into the dedicated MIT workspace package `@open-mercato/search-token-provider-postgres` (open-mercato…
- [ ] 👤 #12036 refactor(cache): prefix Enterprise managed cache provider packages with enterprise- — risk medium · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12036#issuecomment-7573755737) (1×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Renames the four private, Enterprise-licensed managed cloud cache provider packages so every commercial Enterprise workspace package follows the enterprise- naming convention (matching enterprise-queue-, enterprise-backup-storage-, and ent…
  - First step: P0 → Select each renamed provider from representative app, worker and maintenance startup paths with either Enterprise activation flag disabled. → Selection returns sanitized unavailable before reading credentials or opening connections; n…

**checkout**

- [ ] 👤 #12179 fix(checkout): enforce checkout.viewPii across transaction search and relation options — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/12179#issuecomment-7607442175) (3×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Follows up on 12126 (which added checkout.viewPii to checkout:checkouttransaction global search config) by closing two remaining checkout.viewPii authorization gaps and adding end-to-end integration test coverage:
  - First step: P0 → A checkout viewer without checkout.viewPii searches a unique payer email/name in Transactions and global search. → No payer match or PII oracle; exact transaction UUID returns the record with all payer fields masked. →

**events**

- [ ] 👤 #12197 fix(db): hoist ormStates and event bridge pools to globalThis and bound secondary pools (12194) — risk high · priority high · issues #12194 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12197#issuecomment-7595755171)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Production next-server processes previously initialized two independent primary MikroORM / pg-pool instances (2 × DBPOOLMAX) because ormStates in packages/shared/src/lib/db/mikro.ts was module-local while Next.js App Router loads shared pa…

**data_sync**

- [ ] 👤 #9660 feat(datasync): an adapter declares its own default batch size — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/9660#issuecomment-7454715131) (2×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: The original branch was based on develop and had drifted 132 commits behind main. Merging main in produced 10 conflicted files — the adapter interface, the dashboard page, the two start-run test suites, the new integration spec, and five d…
  - First step: P0 → In a disposable environment register a test adapter declaring 500. As a scoped sync operator, request options, start without batchSize, then start with 100. Repeat with a narrow role lacking run permission and a foreign tenant/organiz…

**customer_groups**

- [ ] 👤 #10005 feat(customergroups): add currency, approval-policy, quote-request and PO-number group terms — risk high · priority medium · 🗄 migration · steps: PR description
  - Why: QA approval is stale or its tested head is unverified
  - What changed: Step CG1 of the eComm Release 5 re-landing (spec §14). A customer group can now store four more commercial terms: termscurrencycode, approvalpolicy (buyer merchant both), allowquoterequests and requiresponumber. Each is nullable, and null…
  - First step: Full gate: green except create-mercato-apptest. Its live Codex/Claude harness cases are a known local-only failure, and no create-app file is touched.
- [ ] #11792 feat(optimistic-lock): reserved version zero for first saves (Phase 1, featuretoggles overrides) — risk high · priority low · [QA steps](https://github.com/open-mercato/open-mercato/pull/11792#issuecomment-7447649525) (14×P0)
  - Why: labelled qa-batch-check
  - What changed: A feature toggle override is created by its first save. Until now the override card sent no version while no override existed, so the server skipped the check. When two admins opened the card before either saved, the second save silently o…
  - First step: 1 / P0 → Both sessions open the toggle's global page with no override. B saves saved by admin B; A submits stale from admin A from the original page → B: PUT 200 with lock 1970-01-01T00:00:00.000Z. A: PUT 409 optimisticlockconflict, sent w…

**wms**

- [ ] 👤 #10020 refactor(wms): extract wmsReservationService behind the inventory reserve and release commands — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/10020#issuecomment-7308161959) (5×P0)
  - Why: QA approval is stale or its tested head is unverified
  - What changed: Step W1 of the availability contract's Phase 3 (§13, §4.1b). Today wms.inventory.reserve and .release fork their own EntityManager and open their own transaction. A caller that is already inside a transaction therefore can't compose them w…
  - First step: P0 → As a WMS user, with on-hand stock of one variant in a warehouse: in the backend WMS inventory console open the Reserve inventory dialog and reserve part of the stock (POST /api/wms/inventory/reserve). → Reservation is created; reserve…

**audit_logs**

- [ ] 👤 #10141 feat(sales): recurring orders — phase 1, recurrence on quotes and orders — risk high · priority medium · 🗄 migration · steps: PR description
  - Why: QA approval is stale or its tested head is unverified
  - What changed: Tracking plan: .ai/runs/2026-11-23-pr-10141-recurring-sales-qa.md Status: complete
  - First step: 10468: Rejects rejected / cancelled / onhold statuses on recurring orders and blocks converting rejected recurring quotes (409 recurringorderusecancel, case-normalized).
- [ ] 👤 #10266 feat(customers,sales): support custom fields on addresses — risk high · priority medium · 🗄 migration · issues #5231 · [QA steps](https://github.com/open-mercato/open-mercato/pull/10266#issuecomment-7575066858) (3×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Let staff configure and save address fields in CRM and Sales while preserving historical order and quote values.
  - First step: P0 → Create narrow staff in two organizations with different CRM and order/quote read/manage grants. Read address lists, detail and full exports, then explicitly copy a foreign or unauthorized CRM address. → Each read/write remains inside…

**.devcontainer**

- [ ] 👤 #11616 feat(encryption): KMS-unavailable policy Phase 2 — policy and enforcement — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/11616#issuecomment-7436680000) (3×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Implements Phase 2 (policy and enforcement) of .ai/specs/2026-11-25-tenant-encryption-kms-unavailable-policy.md, as designed on spec PR 11602 (D27–D48, merged).
  - First step: P0-3: portal signup and onboarding, existing vs new address, Vault down → Vault only → ✅ PASS → Signup: identical 500 {"ok":false,"error":"An error occurred. Please try again."} for both (about 1.0–1.2 s). Onboarding: identical 500 "Someth…

**eslint.config.mjs**

- [ ] #11655 fix(framework): preserve list error and expansion state and honor integration cache settings — risk high · priority medium · issues #7642, #11153, #11214 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11655#issuecomment-7600807444) (1×P0)
  - Why: labelled qa-batch-check
  - What changed: Issues Change or verification --- --- 7642 The integration runner honors the app’s CRUD cache setting, defaults to enabled, and rejects reuse when the running server has a different effective setting. Related specs now use the app’s flag p…
  - First step: P0: Configure the managed integration server with CRUD caching off and on. Confirm matching settings reuse it, a mismatched live setting is refused, and an expired/build-stale instance follows the rebuild path first. Check scoped cache-hit…

**.husky**

- [ ] 👤 #11660 fix(i18n): preserve translations and localize admin workflows — risk high · priority medium · issues #6347, #6452, #7581, #7802, #8330, #9239, #11175, #11216, #11268, #11561 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: This batch addresses ten localization defects found on main. It protects staged locale dictionaries from new translation debt, preserves translations when users remove or restore records, and localizes admin workflows across catalog, audit…
  - First step: Head f53a3fa8c707798bd99b44ca94700c1a481e1f29 includes main at f05dc2ee469bf053f919bd6a449fa945f4198fa0. This merge brings in the upstream WMS test fix 11663. The full PR patch against its base is byte-identical to the previous run. On 9e9…

**channel_ms365**

- [ ] 👤 #11746 fix(channel-ms365): ingest mail received between connect and a late first poll (11718) — risk high · priority medium · issues #11718 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11746#issuecomment-7439500053)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: A Microsoft 365 channel stored no sync starting point at connect. bootstrapDelta set the floor to 2 minutes before the first successful poll, so if that poll ran late or kept failing, mail received after the connect was silently skipped.
  - First step: Fixtures: an MS365 sandbox organization and user (createMs365Sandbox in channelms365/integration/fixtures.ts), a CRM person with a sender email, and a local HTTPS fake for Entra ID/Graph. Point the app at the fake with OMCHANNELMS365LOGINB…

**cli**

- [ ] 👤 #11750 fix(queue): reject createModuleQueue enqueue for externally routed queues (11711) — risk high · priority medium · issues #11711 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11750#issuecomment-7442111370)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: An operator could route a queue to an external driver while its producer still used createModuleQueue. The worker consumed from the external broker, the producer kept writing to Local/BullMQ, and the job stayed pending with no error.
  - First step: Fixtures: two products created via POST /api/catalog/products and one category name, all with a run stamp. The routed variant needs the partner-driver fixture registered, the four catalog queues qualified, and QUEUESTRATEGY=npm:`@queue-fix…

**channel_gmail**

- [ ] 👤 #11767 fix(channel-gmail): ingest mail received between connect and the first fetch (11717) — risk high · priority medium · issues #11717 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11767#issuecomment-7443422804)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: A Gmail channel without active push (no Pub/Sub topic, or users.watch refused) silently skips mail that arrives between connect and the first history fetch, because that fetch takes the current historyId as its starting point and returns n…
  - First step: a CRM person whose email is the sender, because inbound mail is only admitted from a known contact;

**core**

- [ ] #11906 feat(customers): CRM deal types (7700) — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/11906#issuecomment-7524791469) (3×P0)
  - Why: labelled qa-batch-check
  - What changed: Implements CRM deal types, umbrella 7700 phase 1, step 2, slice 4. It follows the spec .ai/specs/2026-10-22-crm-deal-types.md, which was merged in 7820 and revised in this PR through three council rounds.
  - First step: P0 → Create tenant-scoped readers and a settings administrator with split grants. Exercise deal list/detail, aggregates, CSV export and deal-type dictionary reads in selected and All organizations, then submit dictionary entry/sort writes…

**query_index**

- [ ] 👤 #11958 perf(queryindex): coalesce expired coverage refreshes — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/11958#issuecomment-7521418020) (2×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Concurrent custom-field list reads could all recount the same expired coverage snapshot. Share the refresh in process for readers that use the same registered runtime database executor, effective row visibility, and coverage scope.
  - First step: P0 → With Enterprise Tenant Boundaries enabled in a production build, use two narrow tenant-bound actors; expire a synthetic People coverage tuple and overlap equivalent list reads with a read in another tenant/organization. → Equivalent p…

**business_rules**

- [ ] 👤 #12210 feat(core): add built-in referenceexists resolvers for core modules — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12210#issuecomment-7601775945)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Agent Orchestrator's referenceexists output-integrity rule previously shipped only attachments.documentsection as a production resolver, leaving business agents without out-of-the-box verification for core CRM, sales, catalog, and business…
  - First step: Evidence: https://github.com/open-mercato/open-mercato/pull/12210issuecomment-7601774523

**sales**

- [ ] 👤 #11237 refactor(workflows): correct event ownership for shipped demos — risk high · priority low · 🗄 migration · issues #11194 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11237#issuecomment-7264324422) (1×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Shipped demos emit workflows.example. events. These still work in EMITEVENT and are excluded from workflow triggers and outbound webhooks. Sales declares the three existing sales.order.approval. events used by its built-in approval workflo…
  - First step: P0 → On disposable copies of the original shipped workflow definitions, apply the upgrade action twice. → Only the identified original seed event names change; customized and module-owned definitions remain unchanged; the second run is a n…

**package.json**

- [ ] 👤 #11789 fix(integrations): explain unreadable credentials and return actionable errors (11585) — risk high · priority low · issues #11585 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11789#issuecomment-7449405941)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: When stored integration credentials cannot be read (key store outage, changed key, or encryption turned off), admins saw an empty form or "Unconfigured" with no explanation. They now see why and what to do, on the integration and bundle pa…

**currencies**

- [ ] #9445 fix(customers): resolve deals summary currency across all organizations in scope — risk unset · priority high · issues #8243 · steps: PR description
  - Why: QA approval is stale or its tested head is unverified
  - What changed: Under All organizations, GET /api/customers/deals/summary took its base currency and its exchange-rate scope from orgFilterIds[0], the first row of an organizations query that has no ORDER BY. When organizations have different base currenc…
  - First step: Summary route:

**cache-provider-jsonfile**

- [ ] 👤 #11229 fix(cache): serialize JSON file cache mutations (11119) — risk medium · priority medium · issues #11119 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11229#issuecomment-7571665000) (2×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: The JSON-file cache takes a cross-process lock around each read, change, and write transaction, including invalidation and lazy expiry cleanup. It publishes entries and their tag index together through an atomic rename. A stale writer lose…
  - First step: P0 → In a disposable deployment using JSON cache, stop every old app/worker process, then start the updated app and workers with the same cache directory. Verify their OS accounts can write the directory. → Existing entries remain readable…

**enterprise-queue-sqs**

- [ ] 👤 #11666 fix(queue-sqs): stop requesting FifoQueue so the SQS driver starts on hosted AWS — risk medium · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/11666#issuecomment-7415435223) (3×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: The Enterprise Amazon SQS queue driver (added in 11289) could never start against hosted Amazon SQS. At startup it validates the source, dead-letter and quarantine queues with GetQueueAttributes and asked for FifoQueue among the attribute…
  - First step: Verdict: ✅ PASS for the three manual QA cases (P0, P1, P2). This change has no UI, so the evidence is command output rather than screenshots.

**storage_s3**

- [ ] 👤 #11713 fix(storages3): make signed upload URLs reach the upload handler (11678) — risk medium · priority medium · issues #11678 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11713#issuecomment-7426181236)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes 11678

**shared**

- [ ] #11721 fix(search): make sorting lists by an encrypted field much faster (11486) — risk medium · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/11721#issuecomment-7427394089)
  - Why: QA approval is stale or its tested head is unverified
  - What changed: Sorting People, Companies or Deals by an encrypted column holds the single app process for seconds. A CPU profile on the issue shows most of that time in the in-memory sort: localeCompare with options built a collator on every comparison,…
  - First step: Deals list re-sorts each server page in the browser by character code, so accented and Ł/Ñ titles land in a different place than on People and Companies. The old code does the same.

**design_system**

- [ ] #11947 perf(design-system): lazy-load the gallery page — risk medium · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/11947#issuecomment-7517000559)
  - Why: labelled qa-batch-check
  - What changed: Refs 4902.

**availability**

- [ ] 👤 #12247 fix(availability): explain refused check quantities (12082) — risk medium · priority low · issues #12082 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12247#issuecomment-7608364273)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: The Availability Check explains whether a refused quantity falls below the minimum, exceeds the maximum, or must be a multiple of the configured increment. The explanation stays with the quantity submitted for that result. The untracked st…

## 🔍 Spot check (14)

**channel_imap**

- [ ] #11716 fix(channel-imap): ingest mail received between connect and the first poll (11707) — risk high · priority high · issues #11707 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11716#issuecomment-7435523522) (7×P0)
  - Why: UI change with no recorded QA evidence
  - What changed: A user who connects an IMAP mailbox loses any mail that arrives before the channel's first poll: connect stored no cursor, so that poll recorded the server's current UIDNEXT and fetched nothing. Connect now reads UIDVALIDITY + UIDNEXT from…
  - First step: P0 mail before connect, mail right after connect, first poll → Created Alice (alice@contact.test). Sent P0-1 to user1 (mailbox uidNext 2). Connected in Profile → Communication Channels (02). Sent P0-2 2.7 s after the 201 → The cursor was s…

**entities**

- [ ] #12024 fix(entities): reject tenant-wide encryption map writes from org-restricted callers (12016) — risk high · priority high · issues #12016 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12024#issuecomment-7543105581)
  - Why: UI change with no recorded QA evidence
  - What changed: Before this change, an admin with entities.definitions.manage whose organization visibility is a restricted list could overwrite the tenant-wide encryption map (encryptionmaps row with organizationid IS NULL). That map applies to tenant-le…

**ui**

- [ ] #10781 fix(ui): recover notification feature lookup after offline startup — risk high · priority medium · issues #10483 · [QA steps](https://github.com/open-mercato/open-mercato/pull/10781#issuecomment-7453985577) (4×P0)
  - Why: adds UI files (packages/ui/src/backend/notifications/useNotificationHandlerFeatures.ts); UI change with no recorded QA evidence
  - What changed: Keep notification handler grants empty when the startup feature lookup fails, for both polling and SSE. Retry when the browser comes back online. Cancel superseded lookups and ignore results from effects that have been cleaned up. Exercise…
  - First step: P0 → In the backend shell, reject the startup POST to /api/auth/feature-check while delivering a notification with permitted, denied and ungated consumers. Restore the endpoint while the browser remains online. Repeat for SSE and the polli…
- [ ] #11837 feat(ui): let DatePicker and Calendar be told what today is — risk medium · priority medium · issues #6326 · steps: PR description
  - Why: feature with UI changes; UI change with no recorded QA evidence
  - What changed: DatePicker and Calendar always read the browser clock for "today": the highlighted day, the footer's "Today" action, the default month and the current-month marker in the month/year grid. An application that knows the current day itself (f…
  - First step: yarn jest --config jest.config.cjs --runTestsByPath src/primitives/tests/date-picker.test.tsx src/primitives/tests/calendar.test.tsx: 68/68 pass.

**agent_orchestrator**

- [ ] #12211 feat(agentorchestrator): eval hygiene, fixture matching, offline CI template, and built-in rubrics — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12211#issuecomment-7602802548)
  - Why: feature with UI changes; UI change with no recorded QA evidence
  - What changed: Closes six evaluation hygiene, CI ergonomics, and judge coverage gaps in `@open-mercato/enterprise` (agentorchestrator):
  - First step: eval-offline uses a runner-local postgres:16 service, persist-credentials: false, zero repository secrets, valid yarn mercato init --no-examples --no-demo-users --email=... --password=... flags, and queries organizations(tenantid, id) with…
- [ ] #12138 fix(agentorchestrator): show user names instead of ids in the trace inspector — risk medium · priority medium · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: The trace inspector (/backend/traces/ ) shows raw user UUIDs wherever a person appears:
  - First step: Updated run-detail-proposals, run-actions-route, run-actions-card, run-manifest-card, taxonomy-surfaces tests: names resolved, tooltips keep ids, fallback to short id.

**search**

- [ ] #11682 fix(search): reject stale Global Search strategy saves with a 409 conflict (11622) — risk high · priority low · issues #11622 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11682#issuecomment-7423296701) (2×P0)
  - Why: UI change with no recorded QA evidence
  - What changed: Admins with search.manage who toggle Global Search strategies on Settings → Search could silently undo each other's change. The page posts its whole local strategy list, and POST /api/search/settings/global-search overwrote the stored valu…
  - First step: P0-1 → Instruction case on a tenant with a stored row → ✅ PASS → B 200, A 409, bar shown. Step 03 →

**feature_toggles**

- [ ] #12185 feat(shared): emit om.crud.conflict counter for 409 conflicts (12177) — risk high · priority low · issues #12177 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12185#issuecomment-7618747238)
  - Why: feature with UI changes; UI change with no recorded QA evidence
  - What changed: Adds the additive OpenTelemetry counter om.crud.conflict (kind: 'counter', unit: '{conflict}', labels kind, path, optional resource.kind) emitted exactly once at each server-side HTTP 409 conflict producer, without modifying HTTP status co…

**catalog**

- [ ] #8771 fix(catalog): search and label both people and company customers in price rules — risk medium · priority medium · issues #8107 · [QA steps](https://github.com/open-mercato/open-mercato/pull/8771#issuecomment-7460232384)
  - Why: UI change with no recorded QA evidence
  - What changed: A user building a catalog price rule for a company customer could not find or select it: PriceCustomerSelect (in PriceScopeSelectors.tsx) only queried /api/customers/people for both search suggestions and label resolution, so company custo…

**wms**

- [ ] #10884 fix(wms): suggest all server-accepted location types in Complete putaway dialog — risk medium · priority medium · issues #10089 · [QA steps](https://github.com/open-mercato/open-mercato/pull/10884#issuecomment-7455672293) (1×P0)
  - Why: UI change with no recorded QA evidence
  - What changed: The "Complete putaway" dialog's "Target location" field only suggested bin locations (loadBinLocationOptions), while the server (FORBIDDENPUTAWAYTARGETTYPES in lib/putaway.ts) only rejects staging and dock targets. A warehouse that stores…
  - First step: P0 → In a disposable warehouse, create a receipt/putaway task and bin, rack, aisle, staging and dock locations; complete a permitted destination through /backend/wms/putaway. Also submit staging/dock directly and attempt a different organi…

**customers**

- [ ] #11934 perf(crm): coalesce field-definition requests on customer lists — risk medium · priority medium · issues #11926 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11934#issuecomment-7518935948) (2×P0)
  - Why: UI change with no recorded QA evidence
  - What changed: People and Companies now share the same custom-field definition payload with their table's fieldsets, basic filters, and auto-discovered columns. The old fieldset effect fetched whenever a parent passed a fresh array, including rerenders w…
  - First step: P0 → In separate authenticated tenant-only and organization-only transitions, keep an old definition read in flight until the new scope renders; open the production advanced filter, then release the old response. → The active scope's row,…
- [ ] #12246 fix(customers): keep the deals pipeline rails below the top bar (12226) — risk medium · priority low · issues #12226 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12246#issuecomment-7610528184)
  - Why: UI change with no recorded QA evidence
  - What changed: The deals pipeline board now has its own stacking context. Its side rails stay above the lanes for horizontal scrolling and beneath the sticky top bar during page scroll. The breadcrumb and profile menu remain clickable when the rails pass…
- [ ] #10395 refactor(customers): cover activity type exclusion (4392) — risk low · priority low · issues #4392 · [QA steps](https://github.com/open-mercato/open-mercato/pull/10395#issuecomment-7453621909)
  - Why: UI change with no recorded QA evidence
  - What changed: Cover excludeInteractionType in both activity sections, including the default of task, a custom note type, null, and an empty string. Verify that selecting the excluded type's chip sends type=note and omits excludeInteractionType. Deselect…

**ai_assistant**

- [ ] #12145 feat(auditlogs): surface access log retention policy and localize MCP tool call label — risk medium · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12145#issuecomment-7586144327) (1×P0)
  - Why: feature with UI changes
  - What changed: Access Log retention visibility: GET /api/auditlogs/audit-logs/access now returns an additive retention object (coreRetentionDays, nonCoreRetentionHours, coreResourceKinds) derived from resolveAccessLogRetentionConfig() without exposing ro…
  - First step: Scenario: All 3 cases from Manual QA instructions (P0 no-audit-access negative control, P1 updated write-triggered retention copy across EN/PL + zero-match filter + 390×844 narrow viewport + 5-locale parity, P1 MCP tool-call row & Escape d…

<details><summary>✅ All PRs in the range (289)</summary>

**agent_orchestrator** (17)

- #9438 fix(web-search): prevent masked keys following changed URLs (9118) — by open-mercato-maintenance · merged 2026-12-10 · Must test
- #12243 fix(agents): isolate run admission by signed principal — by pkarw · merged 2026-12-11 · Must test
- #11819 fix(web-search): report unavailable adapter credentials (11699) — by open-mercato-maintenance · merged 2026-12-06 · CI + smoke only
- #12166 fix(web-search): let adapter switches and selects return to their default (11737) — by kmrosiek · merged 2026-12-11 · Must test
- #12211 feat(agentorchestrator): eval hygiene, fixture matching, offline CI template, and built-in rubrics — by kmrosiek · merged 2026-12-10 · Spot check
- #12214 fix(agentorchestrator): retrieve document sections the agent is permitted to read — by kmrosiek · merged 2026-12-11 · Must test
- #12215 fix(agentorchestrator): reduce financial false positives and add PL/DE/ES prompt-injection patterns — by kmrosiek · merged 2026-12-10 · Must test
- #12235 feat(agentorchestrator): add full side-by-side diff to RunCompareDialog — by kmrosiek · merged 2026-12-11 · Must test
- #12193 fix(web-search): separate provider API response cap from 128 KiB page-fetch limit (12192) — by kmrosiek · merged 2026-12-10 · Covered by automatic QA
- #11785 fix(agentorchestrator): reject stale web search settings saves with a 409 conflict (11736) — by kmrosiek · merged 2026-12-05 · Covered by automatic QA
- #12054 fix(ui): keep optimistic-lock conflict bar sticky below header (11795) — by kmrosiek · merged 2026-12-09 · Covered by automatic QA
- #12136 fix(agentorchestrator): scope custom routes to the selected organization — by pat-lewczuk · merged 2026-12-10 · CI + smoke only
- #12138 fix(agentorchestrator): show user names instead of ids in the trace inspector — by pat-lewczuk · merged 2026-12-11 · Spot check
- #12209 fix(agentorchestrator): fix regression dashboard dataset filter, multi-trial trace links, and arbitrary run compare — by kmrosiek · merged 2026-12-10 · Must test
- #11715 fix(web-search): show a clean settings page right after load (11706) — by kmrosiek · merged 2026-12-05 · Covered by automatic QA
- #11740 fix(web-search): report failed settings saves from the browser — by kmrosiek · merged 2026-12-05 · CI + smoke only
- #11745 fix(web-search): show full adapter names on narrow screens (11738) — by kmrosiek · merged 2026-12-05 · Must test

**ui** (4)

- #9878 fix(ui): fail closed on injected widget ACL gating outside backend chrome — by adeptofvoltron · merged 2026-12-11 · Must test
- #10781 fix(ui): recover notification feature lookup after offline startup — by pkarw · merged 2026-12-08 · Spot check
- #11837 feat(ui): let DatePicker and Calendar be told what today is — by marcinwadon · merged 2026-12-10 · Spot check
- #12115 fix(ui): preserve focus in portaled form fields (12077) — by open-mercato-maintenance · merged 2026-12-10 · Must test

**customers** (14)

- #10585 fix(api): authorize organization targets in scoped payloads (10338) — by haxiorz · merged 2026-12-10 · Must test
- #11827 fix(customers): retry inbound mail when the contact lookup has no current key — by kmrosiek · merged 2026-12-06 · CI + smoke only
- #12218 fix(customers): paginate advanced CRM filters in the query engine (12133) — by open-mercato-maintenance · merged 2026-12-10 · Covered by automatic QA
- #10533 feat(customers): support list filters in deals aggregate (8385) — by haxiorz · merged 2026-12-11 · Must test
- #11683 fix(customers): index deal-scoped interaction and located-address lookups — by kmrosiek · merged 2026-12-04 · CI + smoke only
- #11868 feat(customers): CRM company types (7700) — by haxiorz · merged 2026-12-11 · Must test
- #10408 fix(customers): reuse interaction decryption keys per page (6082) — by haxiorz · merged 2026-12-10 · Must test
- #12023 fix(customers): check label assign permissions against the API key, not its creator (12013) — by haxiorz · merged 2026-12-09 · CI + smoke only
- #11783 fix(search): stop very broad searches from returning 500 (11537) — by kmrosiek · merged 2026-12-05 · CI + smoke only
- #11869 fix(query): use uncorrelated IN subqueries for searchtokens (11862) — by kmrosiek · merged 2026-12-07 · CI + smoke only
- #11934 perf(crm): coalesce field-definition requests on customer lists — by haxiorz · merged 2026-12-10 · Spot check
- #12246 fix(customers): keep the deals pipeline rails below the top bar (12226) — by haxiorz · merged 2026-12-11 · Spot check
- #12042 fix(customers): keep deal note composer stable during background reloads — by kmrosiek · merged 2026-12-09 · Covered by automatic QA
- #10395 refactor(customers): cover activity type exclusion (4392) — by haxiorz · merged 2026-12-10 · Spot check

**telemetry** (6)

- #10874 fix(telemetry): redact PostgreSQL span error details (9804) — by open-mercato-maintenance · merged 2026-12-04 · CI + smoke only
- #12187 feat(telemetry): collapse ARRAY/VALUES lists and bound statement length in sanitizeSqlStatement (12178) — by kmrosiek · merged 2026-12-10 · CI + smoke only
- #12107 fix(telemetry): align runtime-metrics sampling with OTLP export interval (12092) — by kmrosiek · merged 2026-12-10 · CI + smoke only
- #12105 fix(telemetry): eliminate O(n^2) slice overhead and add U&'...' support in sanitizeSqlStatement (12093) — by kmrosiek · merged 2026-12-10 · CI + smoke only
- #11953 fix(telemetry): stop clearing the global resource-timing buffer in browser RUM (5440) — by kmrosiek · merged 2026-12-08 · CI + smoke only
- #12203 test(telemetry): add sanitize-sql regression coverage, UESCAPE polish, and spec/docs sync — by kmrosiek · merged 2026-12-10 · CI + smoke only

**shared** (17)

- #11067 fix(crud): scope response enrichment to record organizations (11046) — by open-mercato-maintenance · merged 2026-12-04 · CI + smoke only
- #11865 fix(auth): isolate API key last-used writes (3813) — by open-mercato-maintenance · merged 2026-12-10 · Covered by automatic QA
- #12106 fix(telemetry): invoke registered error reporters alongside active runtime (12091) — by kmrosiek · merged 2026-12-10 · CI + smoke only
- #12302 fix(shared): safely handle pinned outbound connection failures (12277) — by open-mercato-maintenance · merged 2026-12-11 · Covered by automatic QA
- #11456 perf(encryption): keep request policy reads across flushes that write no map (8990) — by andrzejewsky · merged 2026-12-06 · CI + smoke only
- #11548 perf(encryption): read each encryption-map scope once per request (8990) — by andrzejewsky · merged 2026-12-06 · CI + smoke only
- #11836 fix(crud): superadmin create with no selected organization targets the home organization (11834) — by kmrosiek · merged 2026-12-06 · CI + smoke only
- #11952 perf(query): decorrelate exclusion subquery in buildTokenExclusion — by kmrosiek · merged 2026-12-08 · CI + smoke only
- #12182 feat(shared): add CommandBus span and duration histogram (12175) — by kmrosiek · merged 2026-12-10 · CI + smoke only
- #12206 fix(shared): align CommandBus telemetry with v2 spec audit findings — by kmrosiek · merged 2026-12-10 · CI + smoke only
- #12122 fix(shared): preserve request-local state across duplicate module loads (12090) — by kmrosiek · merged 2026-12-10 · CI + smoke only
- #11721 fix(search): make sorting lists by an encrypted field much faster (11486) — by kmrosiek · merged 2026-12-05 · Must test
- #11823 fix(shared): answer 503 on DB pool timeouts and document per-process scaling (11483) — by kmrosiek · merged 2026-12-06 · Covered by automatic QA
- #11976 fix(shared): aggregate primary pool telemetry across coexisting pools — by kmrosiek · merged 2026-12-08 · CI + smoke only
- #12190 feat(encryption): add DEK cache and pure-decryption duration telemetry metrics (12176) — by kmrosiek · merged 2026-12-10 · CI + smoke only
- #12204 fix(encryption): share metric failure guard via globalThis and sync spec — by kmrosiek · merged 2026-12-10 · CI + smoke only
- #11557 perf(search): stop probing for searchtokens once the process found it (8991) — by andrzejewsky · merged 2026-12-05 · CI + smoke only

**apps** (34)

- #11279 fix(core): use declared view grants for Tasks and dashboard analytics — by haxiorz · merged 2026-12-10 · Must test
- #11510 feat(security): multi-factor authentication for the customer portal (enterprise) — by pkarw · merged 2026-12-10 · Must test
- #11816 fix(encryption): hide unreadable back-office values (11657) — by open-mercato-maintenance · merged 2026-12-07 · Must test
- #11817 feat(encryption): KMS-unavailable policy Phase 3d — release notes, D68 capability check, live QA — by kmrosiek · merged 2026-12-07 · Must test
- #11870 fix(starter): give the encryption preflight a configurable five-minute budget (11815) — by kmrosiek · merged 2026-12-07 · Must test
- #11915 feat(search): add declarative search field policies, plaintext ILIKE bypasses, and keyed HMAC token hashing API — by kmrosiek · merged 2026-12-08 · Must test
- #11916 feat(search): compact keyed HMAC searchtokens schema, online shadow cutover, and rekey CLI (11831) — by kmrosiek · merged 2026-12-09 · Must test
- #11931 perf(backoffice): reuse auth and locales during the first render — by haxiorz · merged 2026-12-10 · Must test
- #12028 fix(security): act in the dispatcher-authorized organization in custom handlers (12014) — by haxiorz · merged 2026-12-11 · Must test
- #12135 fix(ai-assistant): default MCP mutation mode to approval in production — by kmrosiek · merged 2026-12-10 · Must test
- #12234 fix(agentorchestrator,aiassistant): default tool ACL to intersect, MCP mutations to approval, and warn on broad MCP key — by kmrosiek · merged 2026-12-11 · Must test
- #12252 fix(auth): allow staff sign-in to require shared rate limiting — by pkarw · merged 2026-12-11 · CI + smoke only
- #4306 feat(cli): mercato theme init — safe-token brand theming with WCAG validation (DS DX item 3) — by zielivia · merged 2026-12-10 · Must test
- #9717 perf(shared): preserve caller isolation for request memo flag (2977) — by andrzejewsky · merged 2026-12-05 · Must test
- #9978 feat(shared): Money and Currency value objects with MoneyColumns persistence — by wojciechsoczynskithey · merged 2026-12-08 · Must test
- #11280 feat(wms): support standalone inventory and optional Sales fulfillment — by pkarw · merged 2026-12-11 · Must test
- #11515 feat(dataexit): Enterprise Data Exit Kit — scoped tenant/organization export — by pkarw · merged 2026-12-07 · Must test
- #11603 feat(security): fail-closed ReadScope and auditlogs pilot (spec 10631) — by kmrosiek · merged 2026-12-04 · CI + smoke only
- #11672 fix(encryption): reject an empty OMKMSDRIVER in the compose preflight (11659) — by kmrosiek · merged 2026-12-04 · CI + smoke only
- #11770 fix(telemetry): report browser errors through reportTelemetryError (11741) — by kmrosiek · merged 2026-12-05 · Must test
- #11794 fix(search): look up one full-word token per query word (11484) — by kmrosiek · merged 2026-12-07 · Must test
- #11883 fix(customeraccounts): revalidate invitation company scope (2252) — by open-mercato-maintenance · merged 2026-12-10 · Must test
- #11885 feat(dataexit): GDPR subject export with per-module dry run and custom-field identifier lookup — by pkarw · merged 2026-12-09 · Must test
- #11933 feat(redis): optional global Redis key prefix (REDISKEYPREFIX) — by pat-lewczuk · merged 2026-12-11 · Must test
- #11935 feat(db): optional database read replicas, global and per module — by pat-lewczuk · merged 2026-12-11 · Must test
- #12001 feat(dev): calmer dev splash with complete error states, demo accounts on login — by zielivia · merged 2026-12-09 · Must test
- #12005 refactor(release): split UPGRADENOTES into fragments and versioned archives — by kmrosiek · merged 2026-12-10 · Must test
- #10570 fix(communicationchannels): report OAuth state readiness (6252) — by open-mercato-maintenance · merged 2026-12-10 · Must test
- #11742 fix(cli): keep proxied writes from getting 502 after a long event-loop block (11739) — by kmrosiek · merged 2026-12-05 · CI + smoke only
- #11975 fix(telemetry): honor OTELMETRICEXPORTINTERVAL and OTELMETRICEXPORTTIMEOUT in OtlpProvider — by kmrosiek · merged 2026-12-08 · CI + smoke only
- #12146 fix(auditlogs): retain aiassistant.mcptoolcall under core retention by default — by kmrosiek · merged 2026-12-10 · CI + smoke only
- #12051 feat(app): compact cookie notice pill with settings panel — by zielivia · merged 2026-12-10 · Must test
- #12171 chore(cli): deprecate legacy New Relic agent preload (removal in 0.12.0) — by kmrosiek · merged 2026-12-10 · CI + smoke only
- #12109 fix(api): record HTTP duration metrics on early 401/403/429/503 returns (12096) — by kmrosiek · merged 2026-12-10 · CI + smoke only

**auth** (6)

- #11307 fix(ui): isolate ordinary CrudForm mutation headers (11095) — by haxiorz · merged 2026-12-10 · Must test
- #11594 fix(auth): return the managed-identity error for passwordless profile changes (11565) — by open-mercato-maintenance · merged 2026-12-10 · Covered by automatic QA
- #11793 fix(encryption): create a Vault key for new tenants on Vault+fallback installs (regression from 11616) — by kmrosiek · merged 2026-12-05 · Must test
- #12072 fix(auth): record password login bookkeeping after session eligibility (8138) — by open-mercato-maintenance · merged 2026-12-10 · Covered by automatic QA
- #11884 feat(backups): Enterprise admin-panel backups with scheduling, live progress, verify and resume — by pkarw · merged 2026-12-08 · Must test
- #12245 feat(auth): clarify the password length limit — by haxiorz · merged 2026-12-11 · Must test

**queue-provider-bullmq** (3)

- #11360 fix(queue): encrypt persisted job payloads (10178) — by haxiorz · merged 2026-12-10 · Must test
- #12314 feat(queue): attribute queued jobs to their tenant for observability — by kmrosiek · merged 2026-12-11 · CI + smoke only
- #12104 fix(queue): report BullMQ stalled worker events to telemetry (12095) — by kmrosiek · merged 2026-12-10 · CI + smoke only

**dashboards** (1)

- #11432 fix(dashboards): scope role widget assignments to the role tenant (8284) — by open-mercato-maintenance · merged 2026-12-10 · CI + smoke only

**example** (6)

- #11582 feat(encryption): KMS-unavailable policy Phase 1 — dual-key read — by kmrosiek · merged 2026-12-04 · Must test
- #11886 fix(security): enforce server-side authorization and execution boundaries — by pkarw · merged 2026-12-08 · Must test
- #10405 feat(customers): support internal CRM activities — by haxiorz · merged 2026-12-11 · Must test
- #11802 refactor(example): stop importing customers code in example modules — by wojciechszyjka · merged 2026-12-10 · Must test
- #10795 fix(example): localize portal dashboard widgets — by pkarw · merged 2026-12-11 · Must test
- #12261 fix(example): translate the German portal support label — by pkarw · merged 2026-12-11 · CI + smoke only

**workflows** (1)

- #11627 fix(workflows): fail activity refusals without retrying inside the execution transaction (11272) — by adeptofvoltron · merged 2026-12-07 · Covered by automatic QA

**directory** (1)

- #11636 fix(release): restore v0.10 scope and integration checks — by open-mercato-assistant · merged 2026-12-10 · Must test

**channel_imap** (1)

- #11716 fix(channel-imap): ingest mail received between connect and the first poll (11707) — by kmrosiek · merged 2026-12-05 · Spot check

**channel_discord** (1)

- #11790 fix(communication-channels): store each mailbox channel's credentials in its own row (11702) — by kmrosiek · merged 2026-12-06 · Must test

**query_index** (7)

- #11797 fix(search): untokenizable search term on encrypted fields matches nothing instead of every record (11748) — by kmrosiek · merged 2026-12-05 · CI + smoke only
- #11954 fix(query-index): skip unused phase-1 joins and per-row decrypt overhead (11486) — by kmrosiek · merged 2026-12-08 · CI + smoke only
- #11958 perf(queryindex): coalesce expired coverage refreshes — by haxiorz · merged 2026-12-10 · Must test
- #12057 fix(query-index): thread optional transactional executor through encryption and query engine (11996) — by kmrosiek · merged 2026-12-09 · CI + smoke only
- #12055 fix(search): rebuild query index and search tokens for all registered entities (11826) — by kmrosiek · merged 2026-12-09 · CI + smoke only
- #11957 perf(queryindex): bound index existence probes to one SQL row — by haxiorz · merged 2026-12-10 · CI + smoke only
- #12022 fix(queryindex): withhold platform-wide indexer diagnostics from non-superadmins (12018) — by haxiorz · merged 2026-12-09 · Covered by automatic QA

**ai_assistant** (8)

- #11799 fix(encryption): KMS-unavailable Phase 3b — raw writers take their key from the encryption service — by kmrosiek · merged 2026-12-06 · CI + smoke only
- #12143 feat(ai-assistant): propagate MCP audit correlation to actionlogs — by kmrosiek · merged 2026-12-10 · CI + smoke only
- #10883 security(aiassistant): non-disclosure directive for the prompt-embedded session token — by adeptofvoltron · merged 2026-12-10 · CI + smoke only
- #11768 fix(ai-assistant): report unavailable encryption separately from an expired MCP session (11701) — by kmrosiek · merged 2026-12-05 · CI + smoke only
- #11983 fix(ai-assistant): honor MCP dev exposure flags (11964) — by open-mercato-maintenance · merged 2026-12-10 · CI + smoke only
- #12032 fix(ai-assistant): refresh standalone generated registries — by open-mercato-maintenance · merged 2026-12-10 · Covered by automatic QA
- #12145 feat(auditlogs): surface access log retention policy and localize MCP tool call label — by kmrosiek · merged 2026-12-10 · Spot check
- #12236 refactor(ai-assistant): rely on notification i18n keys in pending-action-notify — by kmrosiek · merged 2026-12-11 · Covered by automatic QA

**core** (8)

- #11800 feat(kms-driver-vault): Vault response classification (KMS-unavailable Phase 3a) — by kmrosiek · merged 2026-12-06 · CI + smoke only
- #10664 fix(customers): make standalone deal writes atomic (10130) — by haxiorz · merged 2026-12-10 · CI + smoke only
- #11825 perf(encryption): process-wide implicit KMS and single-flight Vault key reads (11821) — by kmrosiek · merged 2026-12-07 · CI + smoke only
- #11906 feat(customers): CRM deal types (7700) — by haxiorz · merged 2026-12-10 · Must test
- #11950 perf(customers): evaluate deal timing filters in PostgreSQL — by haxiorz · merged 2026-12-10 · CI + smoke only
- #11773 fix(testing): keep the browser's selected organization when getAuthToken logs in (11443) — by kmrosiek · merged 2026-12-05 · CI + smoke only
- #12233 fix(qa): eliminate hanging awaits across 21 integration specs (12228) — by kmrosiek · merged 2026-12-11 · CI + smoke only
- #11733 test(customers): show the API error body when a CRM fixture create fails (11443) — by kmrosiek · merged 2026-12-05 · CI + smoke only

**docker-compose.fullapp.yml** (1)

- #11803 feat(encryption): KMS-unavailable Phase 3c — strict write resolver for Vault-configured KMS — by kmrosiek · merged 2026-12-07 · Must test

**entities** (5)

- #11818 fix(encryption): complete tenant and system key rotation (11662) — by open-mercato-maintenance · merged 2026-12-07 · Must test
- #11941 fix(encryption): provision missing Vault DEK for unmapped stores during key rotation — by kmrosiek · merged 2026-12-08 · CI + smoke only
- #12024 fix(entities): reject tenant-wide encryption map writes from org-restricted callers (12016) — by haxiorz · merged 2026-12-10 · Spot check
- #10904 fix(sales): expose custom fields for shipment items and payment allocations — by adeptofvoltron · merged 2026-12-10 · Must test
- #11949 perf(export): skip repeated counts on export continuations (11946) — by haxiorz · merged 2026-12-11 · Must test

**security** (1)

- #11856 fix(security): clear staff MFA lockout on administrative reset (11726) — by open-mercato-maintenance · merged 2026-12-08 · Covered by automatic QA

**attachments** (2)

- #11860 fix(sync-excel): honor configured private upload storage (11664) — by open-mercato-maintenance · merged 2026-12-10 · Must test
- #7975 fix(attachments): preserve files on independent strict storage failures — by haxiorz · merged 2026-12-10 · Must test

**customer_accounts** (3)

- #11876 fix(customeraccounts): provision default roles per organization — by open-mercato-maintenance · merged 2026-12-11 · Must test
- #11907 perf(queryindex): use tokenizeStrictQuery for searchtokens query lookups — by kmrosiek · merged 2026-12-08 · Must test
- #9167 fix(customeraccounts): avoid false cancellation success after invitation acceptance — by adeptofvoltron · merged 2026-12-10 · Must test

**cli** (6)

- #11878 fix(cli): bind native ephemeral PostgreSQL to loopback (11875) — by open-mercato-maintenance · merged 2026-12-10 · Covered by automatic QA
- #11750 fix(queue): reject createModuleQueue enqueue for externally routed queues (11711) — by kmrosiek · merged 2026-12-05 · Must test
- #11560 perf(cli): reduce standalone production server memory — by andrzejewsky · merged 2026-12-05 · CI + smoke only
- #11774 fix(ci): build and type check the app with enterprise backups enabled (11703) — by kmrosiek · merged 2026-12-08 · CI + smoke only
- #11880 fix(cli): restore lightweight dev-supervisor bootstrap and scheduler start detection — by kmrosiek · merged 2026-12-07 · Covered by automatic QA
- #11822 fix(cli): init preflight says Vault did not answer instead of blaming the token — by kmrosiek · merged 2026-12-06 · Covered by automatic QA

**Dockerfile** (10)

- #11938 refactor(core): move the eCommerce modules into their own packages — by adeptofvoltron · merged 2026-12-11 · Must test
- #11937 feat(encryption): Enterprise cloud KMS drivers and OSS OpenBao driver (9344) — by pkarw · merged 2026-12-09 · Must test
- #11963 feat(attachments): pluggable document OCR providers — by pkarw · merged 2026-12-11 · Must test
- #11973 feat(enterprise/backups): pluggable backup storage providers (Cloudflare R2, GCS, Azure Blob, SSH/SFTP) for UI & CLI — by pkarw · merged 2026-12-08 · Must test
- #12074 feat(search): extract PostgreSQL search-token provider package — by kmrosiek · merged 2026-12-09 · Must test
- #12036 refactor(cache): prefix Enterprise managed cache provider packages with enterprise- — by pkarw · merged 2026-12-10 · Must test
- #12222 fix(db,docker): raise default DBPOOLIDLETIMEOUT to 30s and set UVTHREADPOOLSIZE=16 (12216) — by kmrosiek · merged 2026-12-10 · CI + smoke only
- #11992 fix(docker): let the runner image start as its default omuser (11981) — by kmrosiek · merged 2026-12-08 · CI + smoke only
- #12035 refactor(encryption): prefix Enterprise KMS driver packages with enterprise- — by pkarw · merged 2026-12-09 · CI + smoke only
- #12158 fix(docker): stage workspace manifests in one layer to keep runner under overlay2 depth limit (12147) — by kmrosiek · merged 2026-12-10 · CI + smoke only

**devices** (1)

- #12025 fix(devices): block non-super-admins from targeting super administrator devices (12015) — by haxiorz · merged 2026-12-09 · CI + smoke only

**progress** (1)

- #12027 fix(progress): scope organization-less job SSE events to the job starter (12019) — by haxiorz · merged 2026-12-10 · CI + smoke only

**notifications** (1)

- #12030 fix(api): pass committed IDs to create guard callbacks (7461) — by open-mercato-maintenance · merged 2026-12-10 · Covered by automatic QA

**configs** (2)

- #12121 fix(configs): enforce live installation superadmin on module telemetry (12089) — by kmrosiek · merged 2026-12-10 · Covered by automatic QA
- #12111 fix(configs): separate waiting and delayed jobs in queue status (12094) — by kmrosiek · merged 2026-12-10 · Covered by automatic QA

**checkout** (2)

- #12126 fix(checkout): require PII access for transaction search (12120) — by open-mercato-maintenance · merged 2026-12-10 · Covered by automatic QA
- #12179 fix(checkout): enforce checkout.viewPii across transaction search and relation options — by pkarw · merged 2026-12-11 · Must test

**events** (2)

- #12197 fix(db): hoist ormStates and event bridge pools to globalThis and bound secondary pools (12194) — by kmrosiek · merged 2026-12-10 · Must test
- #12108 fix(events): propagate W3C traceparent through PostgreSQL event bridge (12097) — by kmrosiek · merged 2026-12-10 · CI + smoke only

**data_sync** (1)

- #9660 feat(datasync): an adapter declares its own default batch size — by haxiorz · merged 2026-12-11 · Must test

**customer_groups** (2)

- #10005 feat(customergroups): add currency, approval-policy, quote-request and PO-number group terms — by adeptofvoltron · merged 2026-12-07 · Must test
- #11792 feat(optimistic-lock): reserved version zero for first saves (Phase 1, featuretoggles overrides) — by kmrosiek · merged 2026-12-05 · Must test

**wms** (4)

- #10020 refactor(wms): extract wmsReservationService behind the inventory reserve and release commands — by adeptofvoltron · merged 2026-12-06 · Must test
- #10893 fix(wms): dedupe low-stock notifications and fix availability calc — by adeptofvoltron · merged 2026-12-10 · CI + smoke only
- #10884 fix(wms): suggest all server-accepted location types in Complete putaway dialog — by adeptofvoltron · merged 2026-12-10 · Spot check
- #11999 fix(wms): return validation errors for warehouse assignments (11978) — by open-mercato-maintenance · merged 2026-12-10 · Covered by automatic QA

**audit_logs** (2)

- #10141 feat(sales): recurring orders — phase 1, recurrence on quotes and orders — by pkarw · merged 2026-12-11 · Must test
- #10266 feat(customers,sales): support custom fields on addresses — by haxiorz · merged 2026-12-10 · Must test

**tooling / docs** (53)

- #11036 fix(staff): refresh Support Inbox after reconnect (11032) — by pkarw · merged 2026-12-11 · CI + smoke only
- #12130 fix(ci): audit dependencies on QA batch heads (11493) — by open-mercato-maintenance · merged 2026-12-10 · Covered by automatic QA
- #12306 docs(specs): customer groups credit and approval amounts use Money and MoneyColumns — by adeptofvoltron · merged 2026-12-11 · CI + smoke only
- #12329 fix(inboxops): rename fixture callback to satisfy rules-of-hooks lint — by patzick · merged 2026-12-11 · CI + smoke only
- #11912 docs(specs): search tokens compact storage, tokenization policy, and keyed hashing — by kmrosiek · merged 2026-12-08 · CI + smoke only
- #12164 test(ui): make TC-UI-006 independent of enterprise recordlocks timing — by haxiorz · merged 2026-12-10 · CI + smoke only
- #12172 docs(contracts): trim BACKWARDCOMPATIBILITY.md to restore compatibility context budget — by kmrosiek · merged 2026-12-10 · CI + smoke only
- #11796 docs(specs): KMS-unavailable Phase 3 revised after its pre-implementation audits (D53–D74) — by kmrosiek · merged 2026-12-05 · CI + smoke only
- #11877 test(auth): wait for readiness before checking login refusals (8096) — by open-mercato-maintenance · merged 2026-12-10 · Covered by automatic QA
- #11887 docs(specs): Self-Service Report Builder — by pkarw · merged 2026-12-10 · CI + smoke only
- #11889 docs(specs): Cross-process event transport providers — by pkarw · merged 2026-12-10 · CI + smoke only
- #11890 docs(specs): Distributed rate-limit providers — by pkarw · merged 2026-12-10 · CI + smoke only
- #11891 docs(specs): App-owned npm providers for vector storage — by pkarw · merged 2026-12-10 · CI + smoke only
- #11892 docs(specs): Scheduler Trigger Providers — by pkarw · merged 2026-12-10 · CI + smoke only
- #11893 docs(specs): App-owned npm providers for full-text search — by pkarw · merged 2026-12-10 · CI + smoke only
- #11894 docs(specs): Document OCR providers — by pkarw · merged 2026-12-08 · CI + smoke only
- #11895 docs(specs): PostgreSQL search-token provider — by pkarw · merged 2026-12-09 · CI + smoke only
- #11945 docs(specs): Pluggable Backup Storage Providers (UI & CLI) — by pkarw · merged 2026-12-08 · CI + smoke only
- #11961 docs(specs): align Enterprise GDPR subject execution and module coverage — by pkarw · merged 2026-12-10 · CI + smoke only
- #11962 docs(specs): Additional document OCR providers — by pkarw · merged 2026-12-08 · CI + smoke only
- #11993 docs(specs): multi-destination backups & per-destination scheduling + enterprise backup provider docs — by pkarw · merged 2026-12-10 · CI + smoke only
- #11994 docs(specs): Pluggable storage providers — by pkarw · merged 2026-12-10 · CI + smoke only
- #12034 docs(specs): define Enterprise privacy request intake and review — by pkarw · merged 2026-12-10 · CI + smoke only
- #12181 docs(specs): span and duration histogram for CommandBus execute/redo/undo — by kmrosiek · merged 2026-12-10 · CI + smoke only
- #12186 docs(specs): cache operation metrics for the shared app cache (12173) — by kmrosiek · merged 2026-12-10 · CI + smoke only
- #12221 fix(qa): give TC-APIKEY-3811 its own Playwright budget instead of raising the global CI timeout — by kmrosiek · merged 2026-12-10 · CI + smoke only
- #12285 docs(specs): Enterprise Kafka integration provider (queues, events, scheduler) — by pkarw · merged 2026-12-11 · CI + smoke only
- #12293 fix(create-app): restore Markdown context budget without raising limits (11651) — by open-mercato-maintenance · merged 2026-12-11 · CI + smoke only
- #9062 test(wms): cover translated inbound validation in the browser (8824) — by adeptofvoltron · merged 2026-12-10 · CI + smoke only
- #9170 test(warrantyclaims): add browser regression for claim-detail attachment access — by adeptofvoltron · merged 2026-12-10 · CI + smoke only
- #9401 docs(spec): form-to-deals — source-attribution contract — by haxiorz · merged 2026-12-10 · Covered by automatic QA
- #9515 test(staff): cover responsive timesheet periods (9504) — by pkarw · merged 2026-12-11 · CI + smoke only
- #9646 test(integrations): automate credential destination editor refusal and recovery (9621) — by adeptofvoltron · merged 2026-12-10 · CI + smoke only
- #9790 docs(specs): deferred revenue — explicit ledger transaction, correction holds and 840 provisioning — by haxiorz · merged 2026-12-10 · CI + smoke only
- #9798 test(ui): guard URL flash primary-host handover in a browser — by adeptofvoltron · merged 2026-12-10 · CI + smoke only
- #10589 test(customers): cover optimistic locking on the first activity type edit (7270) — by haxiorz · merged 2026-12-10 · CI + smoke only
- #10742 test(progress): cover authorized cancellation controls (10735) — by pkarw · merged 2026-12-08 · CI + smoke only
- #11602 docs(specs): tenant encryption Phase 2 re-grounded on 11514 (D27–D48) — by kmrosiek · merged 2026-12-04 · CI + smoke only
- #11673 docs(enterprise): record hosted AWS evidence for the ElastiCache cache and SQS queue drivers — by kmrosiek · merged 2026-12-05 · CI + smoke only
- #11695 test(enterprise): cover Keycloak sign-in and stabilize regression suites — by pkarw · merged 2026-12-07 · CI + smoke only
- #11784 docs(specs): reserved version zero for records created on first save (optimistic locking) — by kmrosiek · merged 2026-12-05 · CI + smoke only
- #11873 docs: wrap up the KMS-unavailable policy (spec implemented, 11842 upgrade note) — by kmrosiek · merged 2026-12-07 · CI + smoke only
- #11911 docs(enterprise): record 8-hour multi-replica AWS soak evidence for ElastiCache and SQS — by kmrosiek · merged 2026-12-08 · CI + smoke only
- #11943 chore(skills): gate om-auto-qa-pr follow-up integration test comments on uncovered gaps — by kmrosiek · merged 2026-12-08 · Covered by automatic QA
- #11960 docs(enterprise): add admin-panel backups to README and roadmap — by pkarw · merged 2026-12-08 · CI + smoke only
- #11984 docs(cache): match runbook troubleshooting to visible auth symptoms (11982) — by kmrosiek · merged 2026-12-08 · CI + smoke only
- #12148 docs(gcp): record live GCP qualification evidence for Memorystore and Pub/Sub — by kmrosiek · merged 2026-12-10 · CI + smoke only
- #12183 docs(specs): CRUD conflict counter metric (om.crud.conflict) — by kmrosiek · merged 2026-12-10 · CI + smoke only
- #12184 docs(specs): collapse ARRAY/VALUES lists and bound statement length in sanitizeSqlStatement — by kmrosiek · merged 2026-12-10 · CI + smoke only
- #12189 docs(specs): DEK cache hit/miss and pure-decryption duration metrics for tenant data encryption — by kmrosiek · merged 2026-12-10 · CI + smoke only
- #12195 docs(gcp): promote Memorystore live matrix and record clean-main GCP evidence — by kmrosiek · merged 2026-12-11 · CI + smoke only
- #12244 docs(specs): explain the password length limit — by haxiorz · merged 2026-12-11 · CI + smoke only
- #12317 fix(backups): pin the locale in the progress renderer test — by kmrosiek · merged 2026-12-11 · CI + smoke only

**.devcontainer** (1)

- #11616 feat(encryption): KMS-unavailable policy Phase 2 — policy and enforcement — by kmrosiek · merged 2026-12-05 · Must test

**eslint.config.mjs** (1)

- #11655 fix(framework): preserve list error and expansion state and honor integration cache settings — by pkarw · merged 2026-12-11 · Must test

**.husky** (1)

- #11660 fix(i18n): preserve translations and localize admin workflows — by pkarw · merged 2026-12-07 · Must test

**channel_ms365** (1)

- #11746 fix(channel-ms365): ingest mail received between connect and a late first poll (11718) — by kmrosiek · merged 2026-12-05 · Must test

**channel_gmail** (1)

- #11767 fix(channel-gmail): ingest mail received between connect and the first fetch (11717) — by kmrosiek · merged 2026-12-05 · Must test

**shipping_carriers** (1)

- #11859 fix(shipping-carriers): retry webhook credential key outages (11676) — by open-mercato-maintenance · merged 2026-12-07 · CI + smoke only

**catalog** (3)

- #11955 fix(catalog): bound bulk enqueue with timeout and skip late delivery of failed jobs (11772) — by kmrosiek · merged 2026-12-08 · Covered by automatic QA
- #8771 fix(catalog): search and label both people and company customers in price rules — by adeptofvoltron · merged 2026-12-10 · Spot check
- #11948 perf(catalog): overlap scoped product list reads — by haxiorz · merged 2026-12-10 · CI + smoke only

**create-app** (4)

- #12056 fix(kms): let adopted AWS KMS databases pass startup preflight — by kmrosiek · merged 2026-12-09 · CI + smoke only
- #12037 fix(dev): refresh demo account settings after setup — by pkarw · merged 2026-12-09 · CI + smoke only
- #11665 documentation(compatibility): move change records out of BACKWARDCOMPATIBILITY.md — by kmrosiek · merged 2026-12-04 · CI + smoke only
- #12316 refactor(compatibility): move dated entries out of BACKWARDCOMPATIBILITY.md into fragments — by kmrosiek · merged 2026-12-11 · CI + smoke only

**enterprise-queue-sqs** (2)

- #12180 feat(queue): emit wait-time, job-duration and retry metrics across all queue drivers (12174) — by kmrosiek · merged 2026-12-10 · CI + smoke only
- #11666 fix(queue-sqs): stop requesting FifoQueue so the SQS driver starts on hosted AWS — by kmrosiek · merged 2026-12-04 · Must test

**cache** (1)

- #12188 feat(cache): add cache operation metrics for shared app cache (12173) — by kmrosiek · merged 2026-12-10 · CI + smoke only

**scripts** (5)

- #12191 fix(ci): run only the closest unit tests on PRs unless ci-area labels widen them — by patzick · merged 2026-12-11 · CI + smoke only
- #12039 fix(tests): isolate pg integration tests in ephemeral schemas (12038) — by kmrosiek · merged 2026-12-09 · CI + smoke only
- #12009 fix(ci): preserve mutation scope for large diffs (12004) — by open-mercato-maintenance · merged 2026-12-08 · CI + smoke only
- #12239 refactor(coverage): cap guard exemptions and track deferred decisions (11215) — by open-mercato-maintenance · merged 2026-12-11 · Covered by automatic QA
- #12010 perf(ci): scope Stryker git diff to in-scope files — by kmrosiek · merged 2026-12-09 · CI + smoke only

**business_rules** (1)

- #12210 feat(core): add built-in referenceexists resolvers for core modules — by kmrosiek · merged 2026-12-10 · Must test

**sales** (1)

- #11237 refactor(workflows): correct event ownership for shipped demos — by haxiorz · merged 2026-12-11 · Must test

**search** (5)

- #11682 fix(search): reject stale Global Search strategy saves with a 409 conflict (11622) — by kmrosiek · merged 2026-12-04 · Spot check
- #11830 fix(search): force the presence index for the search token probe (11482) — by kmrosiek · merged 2026-12-06 · Covered by automatic QA
- #11833 fix(search): recover visible matches beyond a hidden token page (11829) — by open-mercato-maintenance · merged 2026-12-06 · Covered by automatic QA
- #11977 fix(search): add deterministic id sort to paginated reindex queries (9070) — by kmrosiek · merged 2026-12-08 · Covered by automatic QA
- #11854 fix(search): stop search CLI commands from hanging on exit (11851) — by kmrosiek · merged 2026-12-07 · Covered by automatic QA

**package.json** (4)

- #11789 fix(integrations): explain unreadable credentials and return actionable errors (11585) — by kmrosiek · merged 2026-12-06 · Must test
- #11686 refactor(ci): require a removal version on every new `@deprecated` tag — by kmrosiek · merged 2026-12-07 · CI + smoke only
- #12113 fix(deps): patch protobufjs vulnerabilities — by open-mercato-maintenance · merged 2026-12-10 · CI + smoke only
- #11812 fix(deps): update minimatch to 11.0.10 — by open-mercato-maintenance · merged 2026-12-07 · Covered by automatic QA

**search-token-provider-postgres** (2)

- #12087 fix(search): harden search-token provider concurrency, locking, and CI smoke selection — by kmrosiek · merged 2026-12-09 · CI + smoke only
- #12124 fix(search): close remaining legacy empty-hash and caller-tx search-token gaps — by kmrosiek · merged 2026-12-10 · CI + smoke only

**database_usage** (1)

- #12123 fix(databaseusage): audit authorized API requests via accessLogService (12098) — by kmrosiek · merged 2026-12-10 · CI + smoke only

**feature_toggles** (1)

- #12185 feat(shared): emit om.crud.conflict counter for 409 conflicts (12177) — by kmrosiek · merged 2026-12-11 · Spot check

**currencies** (1)

- #9445 fix(customers): resolve deals summary currency across all organizations in scope — by marcinwadon · merged 2026-12-08 · Must test

**docker** (2)

- #12021 security(opencode): stop the default chat agent from using native web fetch, task and file tools (12020) — by haxiorz · merged 2026-12-10 · CI + smoke only
- #11940 fix(docker): run encryption preflight once per container boot (11939) — by kmrosiek · merged 2026-12-08 · CI + smoke only

**cache-provider-jsonfile** (1)

- #11229 fix(cache): serialize JSON file cache mutations (11119) — by haxiorz · merged 2026-12-10 · Must test

**storage_s3** (1)

- #11713 fix(storages3): make signed upload URLs reach the upload handler (11678) — by kmrosiek · merged 2026-12-04 · Must test

**communication_channels** (2)

- #11719 fix(communicationchannels): keep unreadable credentials from showing as invalid IMAP credentials (11679) — by kmrosiek · merged 2026-12-05 · Covered by automatic QA
- #11857 fix(communicationchannels): retry outbound delivery through key outages (11842) — by open-mercato-maintenance · merged 2026-12-06 · Covered by automatic QA

**queue** (1)

- #11743 fix(queue): log external worker outcomes and report the handler error (11712) — by kmrosiek · merged 2026-12-05 · CI + smoke only

**cart** (1)

- #11882 fix(cart): restore exact basket contents after merge undo (11619) — by open-mercato-maintenance · merged 2026-12-10 · Covered by automatic QA

**design_system** (1)

- #11947 perf(design-system): lazy-load the gallery page — by haxiorz · merged 2026-12-10 · Must test

**availability** (1)

- #12247 fix(availability): explain refused check quantities (12082) — by haxiorz · merged 2026-12-11 · Must test

**forms** (1)

- #11853 fix(forms): validate runtime submission IDs (11845) — by open-mercato-maintenance · merged 2026-12-10 · Covered by automatic QA

**enterprise-queue-gcp-pubsub** (1)

- #12165 fix(queue): pass array to Pub/Sub testPermissions and enable vm modules for live tests (12131) — by kmrosiek · merged 2026-12-10 · CI + smoke only

**cache-redis-protocol** (1)

- #11710 fix(cache-redis-protocol): keep RESP cache providers compiling when several `@types/node` copies load — by kmrosiek · merged 2026-12-04 · CI + smoke only

**enterprise** (1)

- #11722 fix(enterprise): type check the app with enterprise backups enabled (11703) — by kmrosiek · merged 2026-12-05 · Covered by automatic QA

**data_exit** (1)

- #11896 fix(dataexit): translate Polish tenant and status labels — by pkarw · merged 2026-12-07 · CI + smoke only

**documents** (1)

- #12050 fix(documents): bound template token parsing — by open-mercato-maintenance · merged 2026-12-10 · Covered by automatic QA

**docker-compose.fullapp.dev.yml** (1)

- #12144 fix(docker): forward AUDITLOGS env vars to app and mcp services — by kmrosiek · merged 2026-12-10 · CI + smoke only

**enterprise-cache-provider-google-memorystore** (1)

- #12150 fix(cache): run Memorystore live tests with --experimental-vm-modules and classify loader errors (12132) — by kmrosiek · merged 2026-12-10 · CI + smoke only

- Excluded #11667: earlier batch; its PRs were tested in batch 2026-12-04

</details>

## 🚀 Lifecycle

- **One QA pass** on this batch. Blockers become issues and a comment here mentioning @patzick.
- **Fix forward:** only the stabilizer pushes fix commits onto `stabilize/qa-2026-12-11`. No PR — source or fix — is ever merged into this branch.
- **Green tag:** after a STABLE verdict on a head with a green full suite, tag that head `green/2026-12-11` and push the tag. Never skip it: the next batch's range starts there.
- **Merge back** into `main` with a merge commit only, pinned to the tagged head (after a merge-back conflict: to the resolved head once its full suite is green). Never squash, never rebase.
