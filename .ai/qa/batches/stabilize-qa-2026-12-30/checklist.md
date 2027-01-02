QA batch 2026-12-30, cut on demand from `main`. No PR merges into this branch; only the stabilizer pushes fixes onto it.

| | |
|---|---|
| Stabilizer | `patzick` |
| Base | `main` @ 6fc97be6a6778598f158f9eeff6ed7f1c0f3137f |
| Range under QA | `1ef0f616f4..6fc97be6a6`: 895 PRs. C3 source 2: last green tag green/2026-12-14 (annotated, 1ef0f616f4), the STABLE QA head of batch 12608 (stabilize/qa-2026-12-14). 12608 merged into main as 02bb51d22f (a squash, not a merge commit), so the tag is not an ancestor of main; the range is every main commit the tested build did not contain (cut base 3db321281a onward) and excludes 12608 itself. |
| Batch record | `.ai/runs/2026-12-30-qa-batch.md` |

Range: 1ef0f616f4865974681e6e283ac1a73af2fb8e1a..6fc97be6a6778598f158f9eeff6ed7f1c0f3137f

## 🧪 What QA covers

| Part | PRs |
|---|---|
| ⚠️ Must test | 441 |
| 🔍 Spot check | 68 |
| Optional | 0 |
| Covered by human QA | 1 |
| Covered by automatic QA | 40 |
| CI + smoke only | 345 |

- **By area:** tooling / docs 128 · apps 66 · core 42 · customers 36 · sales 36 · agent_orchestrator 34 · catalog 34 · wms 33 · ai_assistant 31 · auth 31 · customer_accounts 22 · cli 20 · attachments 18 · workflows 17 · cart 16 · ui 16 · shared 14 · Dockerfile 13 · checkout 12 · staff 12 · query_index 11 · warranty_claims 11 · business_rules 9 · communication_channels 9 · messages 9 · audit_logs 8 · search 8 · availability 7 · example 7 · scheduler 7 · forms 6 · inbox_ops 6 · security 6 · api_keys 5 · assisted_selling 5 · create-app 5 · documents 5 · enterprise 5 · entities 5 · notifications 5 · scripts 5 · channel_discord 4 · configs 4 · customer_groups 4 · data_exit 4 · eudr 4 · payment_gateways 4 · planner 4 · promotions 4 · sso 4 · webhooks 4 · .gitignore 3 · calendar_sync 3 · directory 3 · docker-compose.fullapp.yml 3 · onboarding 3 · .yarnrc.yml 2 · channel_gmail 2 · channel_ms365 2 · channel_ses 2 · dictionaries 2 · docker-compose.fullapp.dev.yml 2 · example_customers_sync 2 · guided_tours 2 · integrations 2 · maintenance 2 · phone_calls 2 · shipping_carriers 2 · web-research 2 · yarn.lock 2 · .devcontainer 1 · ai-assistant 1 · assisted-selling 1 · backups 1 · cache 1 · channel_resend 1 · content 1 · currencies 1 · dashboards 1 · database_usage 1 · docker-compose.yml 1 · ecommerce 1 · enterprise-rate-limit-vercel-firewall 1 · enterprise-storage-azure-blob 1 · enterprise-storage-cloudflare-r2 1 · events 1 · finance_previews 1 · gateway-stripe 1 · gateway_autopay 1 · gateway_stripe 1 · jest.config.cjs 1 · kms-driver-vault 1 · package.json 1 · portal 1 · privacy 1 · record_locks 1 · scheduler-provider-local 1 · search-token-provider-postgres 1 · storage_s3 1 · sync-akeneo 1 · sync_akeneo 1 · sync_excel 1 · sync_shopify 1 · tillio 1 · translations 1 · turbo.json 1 · wms_sales 1
- **By type:** fix 617 · feat 130 · docs 57 · test 50 · refactor 22 · ci 9 · perf 4 · chore 3 · build 2 · security 1

**Top risks:**

- #13496 sales: fix(sales): preserve later document edits when refusing stale undo (13494)
- #14059 agent_orchestrator: fix(agentorchestrator): isolate browser sidecar options and allowlist adapter settings (13870)
- #14379 calendar_sync: fix(customers): preserve CRM links, deal history, calendar events and quote recipients (migration)
- #14380 wms: fix(wms): preserve stock counts, serial identity and sales order reservations (14378)
- #14396 finance_previews: fix(finance): preserve posted amounts, payment settlement and warehouse reservations (14395)
- #14415 docker-compose.fullapp.dev.yml: fix(automation): isolate organization data and preserve workflow and delivery state (14401) (migration)
- #8661 warranty_claims: fix(warrantyclaims): arbitrate action writes atomically
- #8975 attachments: fix(attachments): authorize protected document owners before generic uploads
- #9011 ai_assistant: fix(ai-assistant): backfill encryption maps for existing tenants (migration)
- #9524 phone_calls: fix(webhooks): scope transcript and promotion code exhaustion events

**Migrations** (the smoke must show them applied): #9011, #9453, #10541, #12517, #12529, #12549, #12584, #12586, #12624, #12643, #12644, #12649, #12656, #12657, #12659, #12672, #12697, #12741, #12744, #12745, #12746, #12756, #12764, #12786, #12788, #12799, #12801, #12950, #12951, #12969, #12972, #12996, #13020, #13028, #13029, #13059, #13101, #13102, #13130, #13164, #13165, #13285, #13456, #13489, #13561, #13611, #13633, #13697, #13711, #13715, #13734, #13746, #13790, #13838, #13852, #13866, #14011, #14020, #14036, #14073, #14075, #14139, #14187, #14211, #14219, #14228, #14248, #14250, #14300, #14302, #14309, #14316, #14321, #14360, #14362, #14379, #14415, #14422, #14472, #14716, #14752.

**Order.** Smoke first, then the must-test PRs top to bottom (areas with high-risk PRs first; inside an area high risk → high priority), then spot checks. There are 441 must-test PRs: split them across QA sessions on this batch and list each session in the record file.

## ⛔ Open blockers from earlier batches

- none

## ⚠️ Must test (441)

👤 marks PRs that carry `needs-human-qa`.

**sales**

- [ ] 👤 #13496 fix(sales): preserve later document edits when refusing stale undo (13494) — risk high · priority extreme · issues #13494 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: An order or quote undo can restore a snapshot that predates a later editor's work. The restore now checks the header against the saved after-state while holding the existing document lock. If any tracked header value has changed, it return…
  - First step: 54 focused Jest and PostgreSQL cases passed. Six database cases cover header edit, line edit, and line deletion for orders and quotes. Each checks that the later editor's values and the current line state survive the refused undo.
- [ ] 👤 #13008 fix(sales): refuse new shipments on orders whose payments were fully refunded (9289) — risk high · priority high · issues #9289 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13008#issuecomment-7834434686)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Once an order's payments are fully refunded, editing its shipments is blocked, but creating a new shipment still succeeded (recording the shipment and incrementing fulfilled quantities for goods already paid back). This PR makes sales.ship…
- [ ] 👤 #13497 fix(sales): restore soft-deleted credit memos on undo (13492) — risk high · priority high · issues #13492 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Delete retains the credit memo and its lines, so undo now restores the original scoped row under a write lock. This preserves the document number, invoice association, totals, and child records. The command marks the restored memo for norm…
  - First step: The new PostgreSQL regressions reproduced duplicate primary keys for both snapshot-only and legacy undo entries.
- [ ] 👤 #13498 fix(sales): keep invoice and credit memo identities on redo (13493) — risk high · priority high · issues #13493 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Redo of an invoice or credit memo creation now uses the original document ID, number, and issue date from the persisted audit snapshot. It uses the same scoped redo context as order creation, so the sequence allocator runs only for a new d…
  - First step: Both PostgreSQL regressions reproduced the changed ID on main.
- [ ] 👤 #13702 fix(security): document rate-limit failure posture and harden quote/webhook guards (5083) — risk high · priority high · issues #5083 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Records the repo-wide rate-limit failure posture rule and endpoint inventory in apps/docs/docs/framework/security/rate-limiting.mdx (next to Choosing a Failure Posture), and closes the remaining guard/logging/test gaps inside this PR's sco…
  - First step: yarn workspace `@open-mercato/core` test --runTestsByPath src/modules/sales/api/quotes/accept/tests/rateLimit.test.ts src/modules/sales/api/tests/quotes.public-tenant-guard.test.ts src/modules/sales/api/tests/quotes.acceptance.test.ts → 3/…
- [ ] #14034 fix(sales): keep document lock state and version synced across order tabs (14013) — risk high · priority high · issues #14013 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Saving addresses and then immediately creating a shipment — or saving an adjustment and then immediately editing addresses — on /backend/sales/documents/ ?kind=order triggered a false 409 "changed by another user" conflict showing the user…
  - First step: yarn build:packages && yarn generate && yarn build:packages: 136/136 tasks passed.
- [ ] 👤 #10984 fix(ui): handle project load failures and initialize line tax defaults — risk high · priority medium · issues #7391, #8864 · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes 7391 Fixes 8864
- [ ] 👤 #12584 feat(sales): opt-in operation key makes sales.payments.create idempotent per order — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/12584#issuecomment-7741888665)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Checkout needs to record one gateway payment exactly once, even when two owners retry the same step (§7.2 "Fencing at the write boundary", R21, R25, R34). sales.payments.create and POST /api/sales/payments now accept an optional operationK…
- [ ] 👤 #12896 fix(sales): allow quantity undo on partially shipped lines — risk high · priority medium · issues #11081 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12896#issuecomment-7794777617)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Undoing a quantity-only edit on a partly shipped order line returned a price/unit conflict because persisted audit snapshots carry quantities as decimal strings. The shipment guard only rescaled totals for numeric quantities.
- [ ] 👤 #12969 feat(sales): opt-in creation key makes order and quote creation idempotent — risk high · priority medium · 🗄 migration · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Checkout (CH4, CH5b, CH6a) has to create an order or a quote exactly once per checkout attempt, even when a request is retried or races the sweeper. Today nothing stops a retried POST /api/sales/orders from creating a second order. After t…
  - First step: Unit: yarn workspace `@open-mercato/core` test src/modules/sales passes, 251 suites and 2951 tests, including the new suites for the keyed creates, the ledger helpers, the retire command and the lookup.
- [ ] 👤 #13101 feat(sales): fenced order status transitions, a durable cancellation event and deferred staff notification for checkout — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/13101#issuecomment-7842893335)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Checkout confirms and cancels the order it created, and races itself: the payment webhook, the compensation and recovery can all move the same order. Today sales.orders.update writes whatever status it is given, so a late cancel can undo a…
- [ ] 👤 #13164 feat(sales): enforce a checkout quote's approval at public acceptance — risk high · priority medium · 🗄 migration · issues #8818, #9084 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13164#issuecomment-7857026827)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: A checkout quote can carry the cart's B2B approval verdict, and public acceptance honours it.
- [ ] 👤 #13313 fix(sales): undoing an order's creation or quote conversion emits sales.order.deleted, and redoing the creation emits sales.order.revived — risk high · priority medium · issues #13306, #13307, #13308 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13313#issuecomment-7873876860)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Roadmap ADR-6 says an order's stock hold, credit and promotion usage follow its status, and the undo of a delete holds them again. Two staff paths still removed an order behind the consumers' back: the audit-log undo of "Create sales order…
- [ ] #13439 perf(sales): store document undo snapshots once (2980) — risk high · priority medium · issues #2980 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13439#issuecomment-7884069657)
  - Why: QA approval is stale or its tested head is unverified
  - What changed: Sales document commands store the before and after graphs in the snapshot columns. Undo and redo read those columns through the existing fallback. The correction removes 18 duplicate-only envelopes, preserves older replay records and keeps…
- [ ] 👤 #14048 fix(sales): show pre-adjustment subtotal in document summary breakdown (5494) — risk high · priority medium · issues #5494 · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: In the Sales document detail summary breakdown (DocumentTotals), record.subtotalNetAmount and record.subtotalGrossAmount come from calculateDocumentTotals, which persists the post-adjustment total (equal to grandTotalNetAmount / grandTotal…
- [ ] #14134 feat(sales): enforce opt-in document workflow guards (3533) — risk high · priority medium · issues #3533 · steps: none written, see what changed
  - Why: labelled qa-batch-check
  - What changed: Reconciled with current main (preserving full original commit ancestry and authorship from a095cad05cec7b54512e471cd6a89d4d82f1d9a2): Extended LoadShippedQuantityOptions (snapshots.ts) additively with allowedShipmentStatuses while keeping…
- [ ] 👤 #14392 feat(sales): migrate perfSeed to shared kit and add --link-existing — risk high · priority medium · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Migrates packages/core/src/modules/sales/lib/perfSeed/ onto the shared `@open-mercato/shared`/lib/perfSeed kit (14210) and adds optional --link-existing cross-module linking (plus optional --customers-catalog and --catalog-catalog JSON can…
  - First step: yarn workspace `@open-mercato/shared` build — PASS (575 entry points)
- [ ] #14493 fix(sales): invalidate sent quote acceptance link on line and adjustment edits — risk high · priority low · issues #13942 · steps: none written, see what changed
  - Why: labelled qa-batch-check
  - What changed: Unified sent-quote link invalidation (packages/core/src/modules/sales/commands/documents.ts): Extracted a single invalidateSentQuoteAcceptance(em, quote, wasSent?) helper and applied it across all quote mutation commands (sales.quotes.upda…
- [ ] #13759 fix(sales): stop LineItemDialog submit events from bubbling to outer document form (9178) — risk medium · priority high · issues #9178 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13759#issuecomment-7932561882)
  - Why: labelled qa-batch-check
  - What changed: Confirming Add item inside LineItemDialog on /backend/sales/documents/create?kind=order used to bubble React's synthetic submit event from the dialog's embedded out through the portal to the enclosing SalesDocumentForm , triggering either…
- [ ] #13300 fix(sales): fix additional-address mode flip, 404 key, duplicate options, focus, and a11y (8881) — risk medium · priority medium · issues #8881 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Fixes 8881 in the sales document additional-address form (AddressesSection.tsx and all 5 sales/i18n/.json locales), with unit tests and Playwright integration coverage:
  - First step: tsx scripts/i18n-check-sync.ts: PASS (all 101 modules in sync)
- [ ] #14524 fix(sales): hint accepted unit codes and fix localized unit placeholders — risk medium · priority medium · issues #10677 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Fix localized sales.documents.items.quantityUnitPlaceholder values in pl.json, de.json, and es.json so every locale shows an accepted canonical unit code (pc) instead of invalid abbreviations (szt., Stk., ud) that fail with uom.unitnotfoun…
  - First step: Unit tests: lineItemUtils.test.ts (suggested unit selection, available-unit error hints, all 5 locale placeholder/error invariants) and LineItemDialog.customUnitHint.test.tsx (org unit dictionary loading, suggestions, custom-org placeholde…
- [ ] #14142 feat(sales): clarify document notes and team history (923) — risk medium · priority low · issues #923 · steps: none written, see what changed
  - Why: labelled qa-batch-check
  - What changed: Supersedes 10263

**agent_orchestrator**

- [ ] 👤 #14059 fix(agentorchestrator): isolate browser sidecar options and allowlist adapter settings (13870) — risk high · priority extreme · issues #13870 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14059#issuecomment-7973108473)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes 13870.
- [ ] 👤 #12517 fix(agentorchestrator): close PII encryption gaps, fix currencies, rollups, milestones, and indexes — risk high · priority high · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/12517#issuecomment-7708349526)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Closes six P0 data-integrity, security, and scalability defects in the Pre-GA agentorchestrator enterprise module:
- [ ] 👤 #12149 fix(agentorchestrator): resolve instigator audit chain labels (12063) — risk high · priority medium · issues #12063 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: The Instigator audit chain (/backend/audit/by-instigator/[humanUserId]) displays human-readable labels for the instigator, agent actor, on-behalf-of user, and referenced deals instead of raw UUIDs:
  - First step: Ran targeted Jest suites (audit-by-instigator-route.test.ts, audit-by-instigator-route.null-org-feature-scope.test.ts, instigator-audit-page.test.tsx, user-display-names.test.ts): 4 suites / 28 tests passed.
- [ ] 👤 #12657 feat(agentorchestrator): trace export ledger, retention cursor table and audited auto-approval settings — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/12657#issuecomment-7739741873)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: agentorchestrator kept three kinds of operational state in core moduleconfigs. This moves them where they belong:
- [ ] 👤 #12659 refactor(agentorchestrator): store eval-set manifests in agentevalsetsnapshots — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/12659#issuecomment-7743369597)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Before this change, eval suite runs kept their frozen eval-set manifest (up to 5 MiB) and their run settings inside the encrypted agentevalsuiteruns.summary JSONB (evalSet, evalRun, evalMock). That had three costs:
- [ ] 👤 #12661 refactor(agentorchestrator): remove pre-GA backward-compatibility shims and dead aliases — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12661#issuecomment-7739569779)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: agentorchestrator is Pre-GA, so the deprecation protocol does not apply to it yet. It still carried the shims, bridges and dead aliases it collected before that exemption was agreed. This PR (PR 6 / P2a of the agent-platform cleanup) remov…
- [ ] 👤 #12697 refactor(agentorchestrator): promote run-level and guardrail columns onto agentruns and guardrail tables — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/12697#issuecomment-7751805011)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Under the retired zero-DDL policy, agentorchestrator kept first-class run facts in synthetic trace spans and guardrail flags in evidence JSON: In spans (run.manifest / artifact.capture): invoker, principal, entry point, channel, correlatio…
- [ ] 👤 #12741 fix(agentorchestrator): drop dead columns, fix Gated badge and trigger debounce, split proposal disposition — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/12741#issuecomment-7767231886)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: agentorchestrator carried six columns nothing wrote or read, and several columns whose shape caused real bugs:
- [ ] #12813 feat(enterprise): follow tenant date & time settings in enterprise screens — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12813#issuecomment-7794665061)
  - Why: labelled qa-batch-check
  - What changed: Migrates remaining Enterprise UI date and timestamp displays (security, sso, agentorchestrator, maintenance, dataexit, databaseusage) onto `@open-mercato/ui`/primitives/date-format (formatDisplayDate, formatDisplayDateTime, todayInZone, to…
- [ ] #12842 fix(agentorchestrator): refetch cockpit pages on top-bar organization switch (12823) — risk high · priority medium · issues #12823 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12842#issuecomment-7783297586)
  - Why: labelled qa-batch-check
  - What changed: Switching organizations in the top-bar OrganizationSwitcher while viewing Agent Orchestrator cockpit pages (such as /backend/costs, /backend/overview, /backend/traces, /backend/agents, /backend/caseload, /backend/processes, /backend/audit,…
- [ ] 👤 #14328 refactor(agentorchestrator): add scoped DI agentRegistry and custom prefix guard — risk high · priority medium · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Implements Phase 0 (Steps 0.1–0.3) of the UI-defined agents specification (14313) with zero runtime behavior change. Adds a tenant- and organization-scoped async DI AgentRegistryService (agentRegistry) wrapping static code/file agents, enf…
  - First step: yarn build:packages — passed (135/135 packages, `@open-mercato/enterprise` built cleanly).
- [ ] 👤 #14354 fix(agentorchestrator): quick wins for signal reason, pricing, eval runs/cases, and process outcome — risk high · priority medium · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Resolves five independent quick-win defects in `@open-mercato/enterprise` (packages/enterprise/src/modules/agentorchestrator):
  - First step: Scoped unit tests: yarn workspace `@open-mercato/enterprise` test on 23 related suites (disposition-resume, dispose-named-reviewer, dispose-audit-log, model-pricing, pricing-resolver, trace-ingest-llm-manifest, opencode-message-spans, eval…
- [ ] 👤 #14410 fix(agentorchestrator): prevent quadratic token counting and rate-limit token estimates — risk high · priority medium · issues #13869 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Prevents event-loop denial of service and unhandled 500 errors in countTokens() and POST /api/agentorchestrator/tokens/estimate:
  - First step: Unit tests
- [ ] 👤 #12603 feat(agentorchestrator): mark and filter eval runs in Traces (12597) — risk high · priority low · issues #12597 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12603#issuecomment-7730807375)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Operators inspecting Agents → Traces could not tell eval suite replays (AgentRun.source = 'eval') apart from production runs ('runtime') or filter them out. After this change, GET /api/agentorchestrator/runs returns source on every item an…
- [ ] #12606 fix(agentorchestrator): search processes by idempotency key and subject id and fall back on blank subject label (12599) — risk medium · priority medium · issues #12599 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12606#issuecomment-7711857689)
  - Why: QA approval is stale or its tested head is unverified
  - What changed: Operators searching the Agent Orchestrator Processes list (/backend/processes) by an execution's business reference (idempotencyKey or subjectid) got zero results because buildExecutionSearchBranches only searched subjectlabel and a UUID p…
- [ ] #12613 fix(agentorchestrator): enqueue sampled live llmjudge for native runs (12609) — risk medium · priority medium · issues #12609 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12613#issuecomment-7719401055)
  - Why: QA approval is stale or its tested head is unverified
  - What changed: Teams with an enabled llmjudge assertion in agentorchestrator only received sampled live judge verdicts for runs ingested through agentorchestrator.trace.ingest (OpenCode / webhook path). Native-runtime runs persisted traces via captureNat…
- [ ] #12837 fix(agentorchestrator): preserve unsaved section edits on process definition detail page (12822) — risk medium · priority medium · issues #12822 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12837#issuecomment-7782103609)
  - Why: QA approval is stale or its tested head is unverified
  - What changed: On the process definition detail page (/backend/processes/definitions/[id]), saving Triggers, Milestones, or Goal & KPIs previously discarded unsaved edits in the other sections because loadDetail unconditionally called both setTriggerDraf…
- [ ] 👤 #12604 feat(agent-orchestrator): show run-level reasoning tokens on agent runs (12598) — risk medium · priority low · issues #12598 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12604#issuecomment-7718176327)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Operators inspecting agent runs in the Agent Orchestrator previously saw only input and output token totals at the run level, requiring step-by-step inspection to see how many tokens were spent on reasoning ("thinking"). This change surfac…

**calendar_sync**

- [ ] 👤 #14379 fix(customers): preserve CRM links, deal history, calendar events and quote recipients — risk high · priority extreme · 🗄 migration · issues #14377 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14379#issuecomment-8097380803)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: CRM staff can link one customer without replacing unseen deal links. Undoing a rename preserves later relationship edits, and restoring a deleted record keeps its original dates and meeting details. Switching the customer on a quote drops…
- [ ] 👤 #14348 fix(di): mark remaining module di.ts registrars as process-safe (14347) — risk high · priority low · issues #14347 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14348#issuecomment-8150285854)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Enabling OMPROCESSCONTAINERROOT=on previously fell back silently to buildLegacyRequestContainer() on every request because processContainerCompatibilityReason() (packages/shared/src/lib/di/container.ts:391) rejects the process root if any…

**wms**

- [ ] 👤 #14380 fix(wms): preserve stock counts, serial identity and sales order reservations (14378) — risk high · priority extreme · issues #14378 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14380#issuecomment-8097464156)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: An invalid count could clear a balance, concurrent stocktakes could add the same difference twice, and repair could overwrite a later receipt. WMS now validates quantities at the stored four-decimal scale and checks current stock under loc…
- [ ] 👤 #13009 fix(wms): preserve cycle count replay identity and support serial-tracked counts (11344, 11339) — risk high · priority high · issues #11339, #11344 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13009#issuecomment-7814463113)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Bundles two related WMS cycle-count fixes targeting main and backport release/v0.10.x, rebased cleanly onto current main (including 12772's expectedOnHand stale-balance guard and fetchCycleCountOnHand lookup):
- [ ] 👤 #13011 fix(wms): bundle WMS reservation lifecycle, product profile fallback, tracking enforcement, and cycle count fixes — risk high · priority high · issues #10895, #10938, #11037, #11064, #11692, #12794 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13011#issuecomment-7814161681)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Bundles 6 related main-only WMS reservation lifecycle, product-level inventory profile fallback, lot/serial tracking enforcement, and cycle count / notification fixes into a single clean PR with resolved overlaps:
- [ ] 👤 #13059 fix(wms): make ASN receiving retries and putaway safer — risk high · priority high · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/13059#issuecomment-7829798430)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: ASN receipt retries keep a stable attempt ID. The dialog confirms a replay when the server recognizes that attempt and warns when another operator reached the target. Receiving rejects already active serials across ASNs. Putaway validates…
- [ ] 👤 #14010 fix(wms): align putaway start and complete RBAC for leads and operators (10082) — risk high · priority high · issues #10082 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14010#issuecomment-7954466033)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Shared execution policy (packages/core/src/modules/wms/lib/putaway.ts) Exported PUTAWAYEXECUTIONFEATURES = [['wms.manageputaway'], ['wms.adjustinventory']] and assertPutawayExecutionAuthorized (retaining assertPutawayCompleteAuthorized as…
- [ ] 👤 #13013 fix(wms): improve stock availability, inventory visibility, and profile validation — risk high · priority medium · issues #10097, #11126, #11337, #11988, #12631 · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Bundles 6 WMS availability, inventory visibility, and inventory profile fixes targeting main (no backport label):
- [ ] 👤 #14229 feat(wms): add deterministic WMS performance fixture seeder — risk high · priority medium · steps: PR description
  - Why: QA approval is stale or its tested head is unverified
  - What changed: Implements mercato wms seed-perf in packages/core/src/modules/wms/ (stacked on 14210, `@open-mercato/shared`/lib/perfSeed) to generate deterministic, reconciliation-clean WMS performance fixtures across all 12 wms tables in dedicated perfo…
  - First step: yarn workspace `@open-mercato/shared` build — PASS (574 entry points)
- [ ] 👤 #13117 fix(wms): display allocated reservations with scoped state (9759) — risk high · priority low · issues #9759 · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Supersedes 9826
- [ ] #13074 fix(wms): stop reserving stock from archived locations (12960) — risk medium · priority medium · issues #12960 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Stock left on a warehouse location that was archived before the archive-with-stock guard existed could still be reserved, even though availability stopped counting it in 13013. So the storefront could show it as unavailable while a direct…
  - First step: Typecheck 135/135 (uncached); core jest 3807 suites / 42401 tests and shared jest 465 suites / 6445 tests pass; PostgreSQL reservation suite 17/17; eslint, i18n and generate clean, all on the final commit.
- [ ] 👤 #13358 fix(wms): run large inventory imports in a worker (11211) — risk medium · priority medium · issues #11211 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13358#issuecomment-7873876414)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Queue large inventory CSV imports from the WMS dialog and track their progress and row outcomes. The synchronous apply response remains available to existing API clients. Run the existing row commands in a scoped worker. Identical queued o…
- [ ] #13858 fix(wms): reserve the lot whose number is typed in the Reserve dialog (12676) — risk medium · priority medium · issues #12676 · steps: none written, see what changed
  - Why: labelled qa-batch-check
  - What changed: Carries forward 13705 (original implementation by `@pgaluszk`) onto the latest main for same-repository CI, browser QA, and merge-queue readiness.
- [ ] #9761 fix(wms): keep the putaway queue table scrolling inside its card (9757) — risk medium · priority low · issues #9757 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: On WMS → Putaway (/backend/wms/putaway), at a window width of about 800 px the nine-column tasks table spilled past the right edge of its card, and the whole page scrolled sideways. This pushed the page title and the "ASNs" / "Manual putaw…
  - First step: New WmsPutawayQueuePage.tableOverflow.test.tsx checks that the embedded table sits in the scroll container inside the card. It fails without the fix and passes with it.
- [ ] #12576 fix(wms): keep ASN detail labels when one lookup is forbidden (11553) — risk low · priority medium · issues #11553 · steps: PR description
  - Why: QA approval is stale or its tested head is unverified
  - What changed: On the WMS ASN detail page, a user without catalog features (for example a role with only wms.view) saw raw id fragments instead of the warehouse name and staging location code. The label effect sent every id to the warehouse, catalog and…
  - First step: New unit test tests/WmsAsnDetailPage.labels.test.tsx (3 cases) covers a forbidden catalog lookup, per-source routing with dedupe across refetch, and a retry after a transient location failure. All 3 fail on the old code.

**finance_previews**

- [ ] 👤 #14396 fix(finance): preserve posted amounts, payment settlement and warehouse reservations (14395) — risk high · priority extreme · issues #14395 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14396#issuecomment-8097368397)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: A posted amount keeps its original currency when the base currency changes. A payment closes Checkout only when the persisted settlement covers the order. Repeating an allocation or a keyed release preserves the intended stock quantity.

**docker-compose.fullapp.dev.yml**

- [ ] 👤 #14415 fix(automation): isolate organization data and preserve workflow and delivery state (14401) — risk high · priority extreme · 🗄 migration · issues #14401 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14415#issuecomment-8111565257)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Users working across several organizations could see stale results or act in the wrong organization. The seven modules now use the selected scope for data access, permissions and cached views. Workflow edits survive round trips through the…
- [ ] 👤 #14573 fix(deploy): require explicit PLATFORMPORTALBASEURL and PLATFORMPRIMARYHOST in full-app Compose files (13972) — risk high · priority low · issues #13972 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Removes hardcoded openmercato.com defaults from the full-app Docker Compose stacks and bundled Traefik overlay so self-hosted deployments fail fast instead of silently bypassing the application's production PLATFORMPORTALBASEURL guard (pac…
  - First step: node --test scripts/tests/fullapp-compose-portal-base-url.test.mjs — 22/22 passed

**warranty_claims**

- [ ] 👤 #8661 fix(warrantyclaims): arbitrate action writes atomically — risk high · priority high · issues #8579 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Closes 8579. Partially addresses 8725; provider recovery remains unresolved.
  - First step: Normal main merge:711ebca8cfa1e435347c08f13bbc2933a35477b8, incorporating main df20d84e8581643ba81f211281a7da3fbbccb332 and original42df5d8f53.
- [ ] 👤 #13291 fix(warrantyclaims): unify coverage decisions across triage and adjudication (11113) — risk high · priority high · issues #11113 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13291#issuecomment-7869684932)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Previously, warranty coverage was computed independently with conflicting rules: lib/triage.ts recomputed expiry from purchaseDate + warrantyMonths, ignoring explicit warrantyExpiresAt and stored warrantyStatus. services/adjudicationEvalua…
- [ ] 👤 #13646 fix(warrantyclaims): accept locale decimal comma in auto-approve limit (9430) — risk high · priority high · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes the remaining unfixed money input from 9430 on main: Warranty claims → Settings → Auto-approve max amount.
  - First step: Jest (local, main checkout nodemodules with worktree packages/core/jest.config.cjs):
- [ ] 👤 #13722 fix(warrantyclaims): reconcile return tracking across case, spacing, ambiguity, and late awaitingreturn (7405) — risk high · priority high · issues #7405 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes 7405.
  - First step: jest on return-shipment-tracking-subscriber.test.ts, persistent-subscriber-scope.test.ts, claim-commands.test.ts — 3 suites, 224 tests passed.
- [ ] 👤 #13746 fix(warrantyclaims): add durable return-label reservation and idempotency (8725) — risk high · priority high · 🗄 migration · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: PR 8661 (c91567e051, merged 2026-12-16) already landed atomic PESSIMISTICWRITE + refresh: true optimistic-lock arbitration for warrantyclaims line commands (receive, releasequarantine, update, delete, setassessment) and warrantyclaims.clai…
  - First step: Real disposable PostgreSQL (OMWARRANTYCLAIMPGURL=postgresql://postgres:postgres@127.0.0.1:5432/open-mercato, isolated schemas dropped on teardown):
- [ ] 👤 #13800 fix(warrantyclaims): serialize claim decisions and correct credits, recovery, SLA and portal results (13798) — risk high · priority high · issues #13798 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13800#issuecomment-7944498730)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Two staff members could both act on one claim version. A Sales document could also reflect a price that changed during dispatch. The commands now refresh and lock the claim, verify the decision and line state before writing, and compensate…
- [ ] 👤 #13069 fix(warrantyclaims): end the portal tracker for rejected and cancelled claims — risk medium · priority low · issues #9272 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13069#issuecomment-7829788406)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes 9272. Rejected claims end at Decision with the rejection date. Cancelled claims show the completed steps and a dated Cancelled row. The rejection reason and staff note appear on separate lines, and pending item badges reflect the cla…

**attachments**

- [ ] 👤 #8975 fix(attachments): authorize protected document owners before generic uploads — risk high · priority high · issues #8891 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: The generic POST /api/attachments upload route let any caller set the primary entityId/recordId, or a secondary assignments entry, to a documents:document owner without checking whether they could edit that document — bypassing the authori…
  - First step: packages/documents/src/modules/documents/tests/attachment-access.test.ts: extended the existing resolver test to assert create behaves like reassign/delete — denies a non-editor, an archived document, and (in the multi-owner test) requires…
- [ ] 👤 #12768 fix(attachments): cap transfers at 100 attachment IDs — risk high · priority high · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Cap POST /api/attachments/transfer at 100 attachment IDs using the existing shared limit. The request and OpenAPI schemas agree. Larger batches return 400. Built-in catalog callers already batch uploads since 8571. Add enterprise regressio…
  - First step: 34 focused tests passed for transfer validation, attachment owner-access mutations, and catalog client batching.
- [ ] 👤 #12996 fix(attachments): recheck upload owner access at commit — risk high · priority high · 🗄 migration · issues #8763, #8891 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Generic attachment uploads dispatch the existing reassign action for the primary owner and every assignment before storage and again in the attachment transaction. Resolvers that filter for reassign participate in both checks. Documents ta…
  - First step: Pass 1 at b4fc877573 passed 135 focused Core tests, 19 Documents tests with five on disposable PostgreSQL, and four headless Playwright tests across TC-ATT-017, TC-ATT-028 and TC-ATT-039. Comment review · Ready-head CI
- [ ] 👤 #14131 refactor(search): remove deprecated badge field from search and vector presenters — risk high · priority low · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Removes the deprecated, unrendered badge?: string field from SearchResultPresenter (`@open-mercato/shared`/modules/search), VectorResultPresenter (`@open-mercato/shared`/modules/vector), and searchResultPresenterSchema (packages/search/src…
  - First step: yarn build:packages — pass

**ai_assistant**

- [ ] 👤 #9011 fix(ai-assistant): backfill encryption maps for existing tenants — risk high · priority high · 🗄 migration · issues #7644 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Existing tenants with active encryption maps receive the AI assistant's three shipped maps during the normal migrate-before-deploy upgrade. Previously only newly seeded scopes received them, so an upgraded tenant could continue writing cha…
  - First step: Runner: local. Fourteen focused tests passed, including actual disposable PostgreSQL execution, idempotency, tenant/organization scope, disabled-tenant exclusion and preservation of custom hash rules. Package builds, generation and workspa…
- [ ] 👤 #11942 fix(security): patch open dependency advisories and enforce attachment parent-entity authorization — risk high · priority high · steps: PR description
  - Why: QA approval is stale or its tested head is unverified
  - What changed: Addresses all open GitHub Dependabot vulnerability alerts and open draft security advisories in a single PR:
  - First step: The local runner passed the ordered validation gate during this resume, including 114 package typechecks, 112 workspace test tasks and the production app build. The enterprise Chromium run passed TC-API-MSG-006, TC-MSG-004 and TC-UI-8792 o…
- [ ] 👤 #12680 fix(agentorchestrator): propagate AbortSignal and add 1-turn structured-output repair retry — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/12680#issuecomment-7747600684)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Aborted or timed-out MCP/delegated calls previously raced NativeAgentRunner at the dispatcher boundary while the underlying AI SDK model call kept running under a hardcoded 300s timer (resolveNativeRunTimeoutMs() ignored ctx.runTimeoutMs),…
- [ ] 👤 #12773 fix(core,ai,comms): group 13 communications, AI assistant, workflows, and platform bug fixes — risk high · priority high · issues #7914, #8128, #8279, #8736, #9698, #9822, #10217, #11007, #11757, #11969, #12062, #12086, #12275 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12773#issuecomment-7772960516)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Consolidates 13 validated open-mercato-maintenance[bot] bugfix PRs (covering 13 open issues across Communications, Channels, Messages, Inbox Ops, AI Assistant, Workflows, Entities, CLI, and Customer Accounts), cleanly reconciled against cu…
- [ ] 👤 #13277 fix(cart,scheduler,search,create-app): resolve 5 Haxiorz issues (11099, 11109, 8136, 9736, 8145) — risk high · priority high · issues #8136, #8145, #9736, #11099, #11109 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13277#issuecomment-7869533269)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Resolves five open unfixed issues reported by Haxiorz in a single main PR:
- [ ] 👤 #13446 fix(search): use the authorized organization read scope (11048) — risk high · priority high · issues #11048 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Backend search and the AI search tools use the directory resolver’s organization read scope. Selecting a parent includes its readable descendants. Search checks the entity grant in the result’s organization. Record reads and aggregates nar…
  - First step: 140 tests passed across nine focused suites using synthetic records. Coverage includes an authorized descendant, an unrelated organization, a feature-restricted descendant, tenant mismatch, record context, and aggregate visibility. Local s…
- [ ] 👤 #13732 fix(ai-assistant): add audit-verified reconciliation for stale executing actions (5807) — risk high · priority high · issues #5807 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes 5807 by adding an operator-guided, audit-verified reconciliation path for pending AI actions wedged in executing, while strictly preserving the PR 12519 non-replayability invariant.
  - First step: Targeted Jest suites: 17 suites / 294 tests passed:
- [ ] 👤 #14353 fix(ai-assistant): audit inactive-tenant MCP auth rejections and rate-limit DB writes — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/14353#issuecomment-8150729757)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Closes MCP transport-auth audit gap G41 in `@open-mercato/ai-assistant` following Option A:
- [ ] #11242 fix(api): sanitize unexpected server errors (11206) — risk high · priority medium · issues #11206 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Unexpected failures in the reported custom API handlers now return a generic error with a request ID. The handlers report the underlying exception through the existing telemetry runtime so operators can investigate the failure without expo…
  - First step: Local package builds, module generation, translation checks, template parity, and workspace type checking passed. Focused tests covered response redaction, telemetry, and request IDs across core, shared, search, and AI assistant. An additi…
- [ ] 👤 #12973 fix(ai-assistant): isolate MCP tool loader errors per module and allow app-module tools — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12973#issuecomment-7807475980)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Previously, compileBundledRegistry() in packages/ai-assistant/src/modules/aiassistant/lib/generated-registry-loader.ts bundled the entire ai-tools.generated.ts in a single esbuild.build() call, and loadGeneratedModuleAiTools() caught error…
- [ ] 👤 #13201 fix(qa): resolve five QA bugs across forms, design system, entities, work inbox, and AI chat (13182, 12225, 9306, 7891, 7775) — risk high · priority medium · issues #7775, #7891, #9306, #12225, #13182 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13201#issuecomment-7858032028)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Resolves five QA-reported bugs across Forms/Attachments, Design System gallery, Entities, Work Inbox, and AI Chat:
- [ ] 👤 #13275 fix(qa): fix notification undo-dismiss race, AI already-executed card, bulk-delete undo, and catalog extensibility (7556, 7774, 7010, 11562, 11669) — risk high · priority medium · issues #7010, #7556, #7774, #11562, #11669 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13275#issuecomment-7871288759)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Consolidated fix for five open QA reports filed by `@droalina`:
- [ ] 👤 #14184 fix(aiassistant): rank confirm-required stricter than destructive-confirm-required and default unmarked mutations to destructive (13893) — risk high · priority medium · issues #13893 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Previously, POLICYRESTRICTIVENESS ranked destructive-confirm-required (1) stricter than confirm-required (2) in both the backend (packages/ai-assistant/src/modules/aiassistant/lib/agent-policy.ts) and the Agent Settings UI (AiAgentSettings…
  - First step: yarn build:packages && yarn generate && yarn build:packages — passed (134/134 tasks).
- [ ] 👤 #14243 fix(aiassistant): enforce Code Mode sandbox output limits and per-user/tenant slots (13896) — risk high · priority medium · issues #13896 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes two Code Mode DoS vectors in `@open-mercato/ai-assistant`:
  - First step: yarn workspace `@open-mercato/ai-assistant` build — passed (376 entry points).
- [ ] 👤 #14412 fix(sso): revoke session-bound API keys on SCIM deactivation — risk high · priority medium · issues #13884 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14412#issuecomment-8098130066)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Delete session-bound API keys for a user inside ScimService.deactivateUserInTransaction (covering SCIM PATCH active: false, SCIM DELETE, and SCIM POST with active: false), using the resolved tenant ID (so legacy tenantId: null SSO configs…
- [ ] 👤 #14716 feat(agentorchestrator): add UI-defined agent definitions model, compiler, and scoped OSS seams — risk high · priority medium · 🗄 migration · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Implements Phase 1 (Steps 1.1–1.6) of the UI-defined agents specification (following Phase 0 in 14328): adds versioned AgentDefinition storage (agentdefinitions) with stacked MikroORM migration, encryption, privacy, and data-exit coverage;…
  - First step: Local validation (runner: local, head ba5c7dbe63 + plan doc 6f4064910a): yarn build:packages (135/135), yarn generate, second yarn build:packages, yarn i18n:check-sync, yarn i18n:check-values --baseline, yarn i18n:check-usage, yarn typeche…
- [ ] 👤 #13281 fix(ai-assistant): moderate client-supplied chat history before model dispatch (7602) — risk medium · priority high · issues #7602 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13281#issuecomment-7868457237)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Screen all client-supplied chat text before model dispatch when input moderation is active and supported.

**phone_calls**

- [ ] 👤 #9524 fix(webhooks): scope transcript and promotion code exhaustion events — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/9524#issuecomment-7796909427)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Supersedes 7174

**apps**

- [ ] 👤 #10487 fix(app): send Strict-Transport-Security and Permissions-Policy in production (10174) — risk high · priority high · issues #10174 · [QA steps](https://github.com/open-mercato/open-mercato/pull/10487#issuecomment-7114812190)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Production responses already carried Content-Security-Policy, Referrer-Policy, X-Content-Type-Options and X-Frame-Options, but no Strict-Transport-Security and no Permissions-Policy — leaving first-visit HTTP interception open and letting…
- [ ] 👤 #10541 feat(security): add staff sign-in activity and new-device alerts — risk high · priority high · 🗄 migration · issues #8106 · [QA steps](https://github.com/open-mercato/open-mercato/pull/10541#issuecomment-7713218936)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Enterprise administrators can filter staff sign-in history and open details within their authorized tenant and organization scope. Staff can view recent attempts in their security profile and receive optional in-app alerts for new devices.…
- [ ] 👤 #12518 feat(queryindex): allow operators to exclude entity types — risk high · priority high · issues #5583 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12518#issuecomment-7707214987)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Operators can set OMQUERYINDEXENTITYBLOCKLIST to exact entity IDs. Query-index rebuilds skip those types, and ordinary writes remove the revisited record's existing scoped projection and PostgreSQL tokens. The setting is empty by default.…
- [ ] 👤 #12558 fix(ui): resolve 15 shared form, filter, table, and CRM list issues (UI-01..UI-15) — risk high · priority high · issues #11096, #12618, #12621, #12622 · steps: PR description
  - Why: merged with an unresolved failed QA verdict
  - What changed: Resolves all 15 shared UI form, filter, table, and CRM list reliability issues (UI-01 through UI-15) from the Open Mercato 1.0 UI components review report in a single PR.
  - First step: Unit tests:
- [ ] 👤 #12644 fix(security): remediate all 32 canonical security findings across core, enterprise, checkout, events, and CLI — risk high · priority high · 🗄 migration · steps: PR description
  - Why: merged with an unresolved failed QA verdict
  - What changed: Hardens all 32 findings from the canonical-findings (1).csv security audit (2 High, 24 Medium, 6 Low) across core, enterprise, checkout, CLI, events, shared, and app proxy surfaces in a single consolidated PR.
  - First step: yarn build:packages && yarn generate && yarn build:packages — PASS
- [ ] 👤 #12695 fix(core): group 15 access-control, scoping, and data-integrity bug fixes — risk high · priority high · issues #6999, #7134, #7338, #8720, #10528, #11492, #11760, #11990, #12238, #12443, #12446, #12561, #12578, #12579 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12695#issuecomment-7749103280)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Groups 15 validated, still-relevant OSS core-platform bug fixes from open open-mercato-maintenance[bot] PRs covering access control, organization scoping, and data integrity into one cohesive PR (zero database migrations, zero enterprise-o…
- [ ] 👤 #12769 fix(security): resolve open security advisories, Dependabot, and CodeQL alerts — risk high · priority high · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Resolves all open GitHub Dependabot vulnerability alerts, open CodeQL code-scanning alerts, and open GitHub security advisories in a single verified PR:
  - First step: yarn build:packages, yarn generate, post-generate yarn build:packages → PASS
- [ ] 👤 #12784 fix(security): group 13 approved backward-compatibility security hardening fixes — risk high · priority high · issues #3487, #6001, #7380, #7616, #7671, #7674, #8281, #9018, #9111, #9135, #9220, #9477, #10388, #10390, #12368 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12784#issuecomment-7775574954)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Consolidates 13 maintainer-approved (`@pkarw`) Backward-Compatibility Emergency Security Exception fixes onto main in a single, cleanly reconciled PR. All 13 Emergency Security Exception waivers (deprecation steps 1–3) were explicitly appr…
- [ ] 👤 #12785 fix(cache): seal tenant records before persistent writes (10179) — risk high · priority high · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Seal tenant cache values and logical keys before writing to Redis, SQLite, JSON-file storage, or a registered cache provider. The cache derives a dedicated AES-GCM key from the existing tenant data key and binds each record to its physical…
  - First step: Local runner. 121 targeted Cache tests passed, including SQLite and JSON-file persistence and a recording provider.
- [ ] #12793 fix(ui): consolidate 15 DataTable, CrudForm, CSP, accessibility, and frontend i18n fixes — risk high · priority high · issues #9457, #11411, #11415, #11761, #11874, #12045, #12434, #12560, #12733, #12754 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12793#issuecomment-7777458375)
  - Why: labelled qa-batch-check
  - What changed: Consolidates 15 verified, still-relevant open UI, accessibility (a11y), Content Security Policy (CSP), messaging, and frontend i18n bug-fix PRs (plus the CSP regression test from 11530, whose production fix already landed on main via 12529…
- [ ] 👤 #12983 fix(platform,ui): bundle 8 privacy, email diagnostics, mutation-guard, workflow, content, and UI fixes — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/12983#issuecomment-7824600634)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Bundled backport (release/v0.11.x) consolidating 8 open maintenance fixes across privacy, queued system email diagnostics, custom-route mutation guards, workflows, UI time input, public legal pages, cookie settings popover, and directory t…
- [ ] 👤 #13014 fix(auth): support bounded inventoried password verification — risk high · priority high · issues #11462, #11489 · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Adds an opt-in exact-profile verification schedule for 11489 while preserving existing passwords. Every configured Argon2/bcrypt profile executes in a fixed order under bounded admission; an unlisted historical profile still verifies throu…
- [ ] 👤 #13016 fix(setup): require production encryption keys and preserve OpenAPI schemas — risk high · priority high · issues #8639, #10176 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Require a key source before the production web server and long-running CLI services start when tenant encryption is enabled. Keep the existing published-key checks and explicit encryption opt-out. Use the application's PostgreSQL TLS optio…
  - First step: Reviewed and retested the exact head fce459acaf477387703c05ceb4e599f5f99be8ed. In-scope fixes cover early CLI startup, DI refusal propagation and the hosted rotation test fixture. Review retest · QA retest
- [ ] 👤 #13028 fix(portal): enforce organization slug ownership and tenant portal access — risk high · priority high · 🗄 migration · issues #9140, #9162 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Reserve live organization slugs case-insensitively across tenants. The migration keeps the oldest owner and assigns suffixes to the other organizations. The public lookup and portal entry points share host-aware resolution and bind session…
  - First step: The pinned source checks were green. The directory patch adds PostgreSQL repair and rollback coverage, TC-DIR-012 for slug allocation and lookup, and TC-DIR-023 for the mobile edit form. The customer accounts patch adds TC-PORTAL-014 for a…
- [ ] 👤 #13561 feat(dashboards): add saved views, shared filters, custom metrics and a daily Brief — risk high · priority high · 🗄 migration · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Supersedes 3766 by `@haxiorz` and 12167 by `@zielivia`. Review and merge this PR once. The UI branch already contains the dashboard implementation from the earlier branch. This branch preserves that history and the design owner's original…
- [ ] 👤 #13652 fix(cli): generate static module instrumentation hooks for serverless NFT tracing (13640) — risk high · priority high · issues #13640 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes 13640
  - First step: CLI & generator unit tests: module-instrumentation.test.ts, generators.test.ts, module-id-collisions.test.ts, output-snapshots.test.ts, structural-contracts.test.ts, generate-watch-{plan,runner,structure}.test.ts, module-package.test.ts, m…
- [ ] 👤 #14049 fix(security): harden session cookies and patch vulnerable dependencies — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/14049#issuecomment-7969641107)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Session cookie hardening (cookie-tossing defense & duplicate-cookie rejection): Adds an opt-in OMSESSIONCOOKIEPREFIX environment variable ("" default, "Host-" or "Secure-") backed by a single shared helper (`@open-mercato/shared`/lib/auth/…
- [ ] 👤 #14068 fix(integrations): scope environment presets away from self-service tenants (13871) — risk high · priority high · issues #13871 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Deployments with SELFSERVICEONBOARDINGENABLED=true and operator-configured provider environment presets (OMINTEGRATION, OMCHANNEL, OMELEVENLABS, or system email env vars) previously copied the operator's credentials into every newly signed…
  - First step: Built and generated all 136 workspace packages (yarn build:packages && yarn generate && yarn build:packages).
- [ ] 👤 #14122 feat(onboarding): screen self-service signup jurisdictions — risk high · priority high · issues #2407 · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Supersedes 13051
- [ ] 👤 #14472 fix(workflows): harden duplicate-delivery races and unify workflow-activities concurrency — risk high · priority high · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/14472#issuecomment-8151035463)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Eliminates four duplicate-delivery race conditions in `@open-mercato/core` (workflows), unifies and validates workflow-activities concurrency configuration (WORKERSWORKFLOWACTIVITIESCONCURRENCY with legacy WORKFLOWWORKERCONCURRENCY fallbac…
- [ ] 👤 #9453 feat(configs): add tenant date settings and personal time zones — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/9453#issuecomment-7489572248)
  - Why: QA approval is stale or its tested head is unverified
  - What changed: Tracking plan: .ai/runs/2026-12-14-carry-pr-8694-ready.md Status: complete
- [ ] 👤 #11226 fix(ui): localize the Markdown editor toolbar (9265) — risk high · priority medium · issues #9265 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11226#issuecomment-7708962536)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: The shared Markdown editor showed English toolbar labels in CRM activity dialogs even when the app was in Polish. The editor now uses the app’s translations for toolbar labels, tooltips, and block options. It updates in place when the loca…
- [ ] 👤 #11841 feat(ui): allow typing a time in TimePicker — risk high · priority medium · issues #6328 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: TimePicker could only be filled by clicking or arrowing through a slot list (96 entries at a 15-minute step), while the adjacent date field accepts typing. This adds an opt-in allowTypedEntry prop that renders a text field in the popover s…
  - First step: yarn jest --config jest.config.cjs --runTestsByPath src/primitives/tests/time-picker.test.tsx: 79/79 pass. The 4 suites that touch time-picker / TimePicker pass together (145 tests).
- [ ] 👤 #12529 feat(backups): multi-destination backups and per-destination scheduling (11993) — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/12529#issuecomment-7704446609)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Implements Enterprise Multi-Destination Backups & Per-Destination Scheduling (all 4 phases / 15 steps) on top of the shipped pluggable backup storage driver contract (Contract v1) with full backward compatibility for existing single-destin…
- [ ] 👤 #12643 feat(gdpr): implement deployment and data governance specs from 11961 — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/12643#issuecomment-7791404451)
  - Why: QA approval is stale or its tested head is unverified
  - What changed: Implements the GDPR deployment and data governance specs from https://github.com/open-mercato/open-mercato/pull/11961.
- [ ] 👤 #12656 feat(customers): support multiple company tax and registration identifiers (7700) — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/12656#issuecomment-7806874837)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Add country-qualified tax and registration identifiers to company creation and detail. Warn about duplicates among accessible companies while preserving the existing VAT ID and allowing branches to share an identifier.
- [ ] 👤 #12696 fix(core): preserve response headers and scope selections, improve WMS validation — risk high · priority medium · issues #5633, #5713, #6310 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12696#issuecomment-7748638403)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Consolidates all 6 still-relevant, non-ledger fixes, tests, and refactors from open August–September 2026 PRs, freshly re-implemented against current main (zero database migrations, zero enterprise files, zero general-ledger changes):
- [ ] 👤 #12765 fix(ui): reload page data on organization switch and guard unsaved work — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12765#issuecomment-7775191271)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: When you switch organization (or tenant) in the top bar, some backend pages kept showing the previous organization's data until a full reload (12726 Calendar, 12727 Putaway). router.refresh() reruns only server components: useEffect loader…
- [ ] 👤 #12997 feat(customers): consolidate tenant deal status vocabulary — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12997#issuecomment-7824599578)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Status: in-progress Tracking plan: .ai/runs/2026-12-17-delivered-common-ci-c316e5ed-12997.md
- [ ] 👤 #13025 feat(communicationchannels): report system email delivery status from provider webhooks — risk high · priority medium · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: A module that sends a system email (invoice, quote, reminder) through sendEmail() cannot tell whether the email was delivered. Once Resend accepts the message the caller records it as sent; a later bounce ("mailbox does not exist"), spam c…
  - First step: packages/channel-resend: npx jest (5 suites, 53 tests): new webhook.test.ts covers valid signature, other secret, tampered body, stale timestamp, missing secret, missing headers, webhook- header names, tenant / organization tag mismatch, t…
- [ ] 👤 #13165 feat(customergroups): notify approvers and e-mail buyers about purchase approvals — risk high · priority medium · 🗄 migration · issues #8424 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Staff notification. When a purchase approval is requested with policy merchant or both, staff holding customergroups.approvals.decide in the organization get the in-app notification customergroups.approval.requested. There is one notificat…
  - First step: Unit tests:
- [ ] #13167 fix: resolve five QA regressions in exports, filters, processes, pricing, and queues — risk high · priority medium · issues #7968, #12364, #12499, #12856, #12860 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13167#issuecomment-7853307680)
  - Why: labelled qa-batch-check
  - What changed: Handles full DataTable export failures in-app and preserves successful file downloads. Keeps true OR alternatives in query normalization while retaining independent tenant and organization restrictions. Returns Process Definitions to the l…
- [ ] #13256 fix(ui,search,catalog,customers): resolve five reported UI and widget recovery issues (12392, 12049, 10440, 11089, 11112) — risk high · priority medium · issues #10440, #11089, #11112, #12049, #12392 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13256#issuecomment-7864408484)
  - Why: labelled qa-batch-check
  - What changed: Fixes 5 open issues reported by `@haxiorz` in a single coordinated PR (with per-version backport PRs targeting every affected release branch):
- [ ] 👤 #13283 refactor(api): ship dispatcher fixes to standalone apps through core upgrades (11208) — risk high · priority medium · issues #11208 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13283#issuecomment-7869474324) (1×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Standalone apps can pick up future authorization, rate limiting, and request handling fixes by upgrading `@open-mercato/core.` Previously, every scaffold kept a snapshot of the dispatcher in its own source tree.
  - First step: P0: In the main app and an upgraded standalone app, a tenant-scoped user must be denied a protected route without its required feature; anonymous requests must receive 401. A foreign tenant or organization selection must not expose records.
- [ ] 👤 #13297 fix(app): apply a public frontend page's generateMetadata in the catch-all (12484) — risk high · priority medium · issues #12484 · steps: PR description
  - Why: QA approval is stale or its tested head is unverified
  - What changed: Module authors who export generateMetadata from a public frontend//page.tsx (the scaffold example example/frontend/blog/[id]/page.tsx does) get no effect today: the generated frontend-routes.generated.ts manifest only exposes the page's de…
  - First step: build:packages ✅, generate ✅ (the generated manifest gives the example /blog/[id] route a loadMetadata and no other route), i18n:check-sync ✅, i18n:check-usage ✅, root typecheck ✅
- [ ] #13580 fix(ui): keep overflow tags and show limit feedback in TagInput (9554) — risk high · priority medium · issues #9554 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13580#issuecomment-7910221198)
  - Why: labelled qa-batch-check
  - What changed: packages/ui/src/primitives/tag-input.tsx: Replaces the nullable appendToList return with a discriminated AppendOutcome (skip limit error added) so maxTags overflow is handled explicitly instead of silently dropped. Preserves overflow text…
- [ ] 👤 #13693 feat(documents): start live collaboration with standalone apps and retry after outages (13685) — risk high · priority medium · issues #13685 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13693#issuecomment-7930442946)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fresh standalone apps include Documents, but live editing previously required a separate WebSocket process and manual configuration. With the new template, yarn dev starts and stops that service alongside the app. Two authorized editors ca…
- [ ] 👤 #14011 feat(messages): multiple recipients, send separately and scheduled send — risk high · priority medium · 🗄 migration · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Multiple recipients: Messages → Compose can address up to 50 external recipients, backed by the new messageexternalparticipants relation. "Send separately": sends one email per recipient so recipients do not see each other's addresses, wit…
- [ ] 👤 #14081 feat(perspectives): clarify and persist set-as-default behavior for saved table views — risk high · priority medium · issues #2036 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14081#issuecomment-7977377327)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Clarifies and persists the "Set as default" behavior for saved table views (perspectives).
- [ ] 👤 #14089 feat(webhooks): make inbound rate limits configurable (10973) — risk high · priority medium · issues #10973 · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Operators can tune inbound webhook admission (POST /api/webhooks/inbound/[endpointId]) via RATELIMITWEBHOOKSINBOUNDPOINTS, RATELIMITWEBHOOKSINBOUNDDURATION, and RATELIMITWEBHOOKSINBOUNDBLOCKDURATION using readEndpointRateLimitConfig('WEBHO…
- [ ] 👤 #14133 feat(ui): keep view-only form data readable with opt-in readable mode (11227) — risk high · priority medium · issues #11227 · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Supersedes 11241 Closes 11227 Refs 12987 Source doc: .ai/specs/2026-11-30-readable-view-only-forms.md Tracking plan: .ai/runs/2026-11-30-readable-view-only-forms.md Status: complete
- [ ] 👤 #14211 feat(ai-assistant): per-tool MCP mutation modes and policies UI — risk high · priority medium · 🗄 migration · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Implements per-tool MCP mutation modes (deny / approval / direct) with organization- and tenant-scoped overrides, hard deployment ceiling (OMMCPMAXMUTATIONMODE), zero-staleness live PostgreSQL enforcement across MCP transports and external…
  - First step: Packages & generation: yarn build:packages && yarn generate && yarn build:packages (134/134 passed); production app build OMBUILDNODEOPTIONS="--max-old-space-size=16384" yarn --cwd apps/mercato build passed (exit 0).
- [ ] #14223 fix(ui): explain reversed advanced date-filter ranges (8275) — risk high · priority medium · issues #8275 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14223#issuecomment-8010806352)
  - Why: labelled qa-batch-check
  - What changed: Fixes 8275 (follow-up from 6448 / 8201).
- [ ] 👤 #14231 feat(ratelimit): add OSS rate-limit telemetry observer seam (Phase 1) — risk high · priority medium · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Implements Phase 1 (standalone OSS rate-limit telemetry observer seam) from .ai/specs/enterprise/2026-12-22-enterprise-apm-rate-limit-overruns.md (spec PR 14230). Previously, tripped rate limits (429) and fail-closed/degraded limiter event…
  - First step: Scoped builds: yarn workspace `@open-mercato/shared` build, yarn workspace `@open-mercato/core` build — PASS.
- [ ] 👤 #14309 feat(apm): add Enterprise APM rate-limit overruns & attack visibility (Phases 2-3) — risk high · priority medium · 🗄 migration · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Implements Phases 2 and 3 (plus Phase 4 capability delta archival) of the Enterprise APM Scalability-Safe Rate-Limit Overruns & Attack Visibility specification, stacked on the Phase 1 OSS telemetry seam (14231).
  - First step: yarn build:packages (135/135) → yarn generate (auto-discovered GET /api/apm/rate-limits, 1024 OpenAPI paths) → yarn build:packages (135/135) — PASS
- [ ] 👤 #14332 feat(queryindex): add default query-index exclusions with additive env and -entity opt-out (14330) — risk high · priority medium · issues #14330 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Previously, OMQUERYINDEXENTITYBLOCKLIST defaulted to empty (""), causing queryindex to project every ORM table into entityindexes and generate PostgreSQL searchtokens for high-churn operational/log tables, M:N join tables, and customers:cu…
  - First step: turbo run build --filter=`@open-mercato/core...`: 23/23 packages built
- [ ] #14336 fix(search): honor OMSEARCHENABLED=false across token strategy, indexer, user search, and notilike (14334) — risk high · priority medium · issues #14334 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14336#issuecomment-8150322062)
  - Why: labelled qa-batch-check
  - What changed: When OMSEARCHENABLED=false (or any falsy boolean value such as 0, no, off, FALSE), search-token code paths previously stayed partially active: TokenSearchStrategy reported itself available and queried metadata before no-oping, /api/search/…
- [ ] 👤 #14352 feat(auditlogs): add OSS actionlogs installation retention and Enterprise opt-off — risk high · priority medium · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Adds installation-wide OSS operational retention for auditlogs.actionlogs controlled by OMAUDITLOGSACTIONLOGSRETENTIONDAYS (default 365 days, 0 disables, any positive integer = 1 allowed) with zero OSS → Enterprise coupling, together with…
  - First step: Added unit tests across shared, cli, auditlogs, configs, databaseusage, and privacy.
- [ ] 👤 #14405 fix(fulltext-meilisearch): decouple Meilisearch task-wait timeout from HTTP request timeout (14398) — risk high · priority medium · issues #14398 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14405#issuecomment-8150947039)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Bulk fulltext reindexes (POST /api/search/reindex) enqueue thousands of fire-and-forget addDocuments tasks in Meilisearch's FIFO task queue, then call purge (deleteByFilter - waitForDeletionTask) for subsequent entities. Previously, packag…
- [ ] 👤 #14752 feat(agentorchestrator): add native agent input attachments (files) — risk high · priority medium · 🗄 migration · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Native agentorchestrator agents (code-defined and AGENT.md file-defined) can now opt into receiving existing platform attachments (image, pdf, and validated UTF-8 text 'file') via the reserved top-level files input envelope across /agents/…
  - First step: Synced with latest origin/main (3affb528d1f) and regenerated (yarn generate, yarn template:sync, package builds, next build).
- [ ] 👤 #14366 feat(docker): add optional no-meilisearch compose overlay and deployment sizing guide (14365) — risk high · priority low · issues #14365 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14366#issuecomment-8150199918)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Self-hosters deploying compose.fullapp.yml on 4–8 GB VPS hosts previously had to fork and hand-edit the Compose files to disable Meilisearch because MEILISEARCHHOST and dependson.meilisearch were hardcoded as required on app and mcp. There…
- [ ] 👤 #12770 fix(deps): consolidate firebase-admin, semver security bumps, and ui/shared runtime deps (11791) — risk medium · priority high · issues #11791 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Consolidates the three still-applicable dependency/package-bump open pull requests into a single conflict-free PR against main with one consistent yarn.lock, preserving original author attribution via Co-authored-by:
  - First step: yarn build:packages → yarn generate → yarn build:packages: passed
- [ ] 👤 #12664 fix(auth): eliminate /login blur-3xl raster cost and render demo notice in SSR (12663) — risk medium · priority medium · issues #12663 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12664#issuecomment-7738558001)
  - Why: merged with needs-human-qa; qa-approved has no qualifying human grant
  - What changed: Users loading /login after the 12052 login redesign hit two client-side rendering regressions that doubled LCP (p50 864 → 1,992 ms) and increased FCP (864 → 1,588 ms) while TTFB stayed flat:
- [ ] 👤 #13155 feat(ai-assistant): add Cheaper Inference as an OpenAI-compatible provider preset — risk medium · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/13155#issuecomment-7848037270)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Adds cheaperinference (Cheaper Inference, https://api.cheaperinference.com/v1, default model gpt-5.4-mini) as a built-in OpenAI-compatible provider preset in packages/ai-assistant/src/modules/aiassistant/lib/openai-compatible-presets.ts, a…
- [ ] 👤 #11648 docs: spotlight the CRM Kanban, role permissions, and automatic approvals — risk low · priority low · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Refresh the four Product spotlight cards on the documentation homepage. The CRM card shows the existing sales Kanban with stage totals and deal cards. The workflow editor remains available beside it.
  - First step: Built the documentation site locally with Docusaurus.

**customer_accounts**

- [ ] #10581 fix(customeraccounts): handle portal session issuance contention (8629) — risk high · priority high · issues #8629 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: A bounded failure to acquire the portal session lock currently turns into a generic 500. When the lock reports a deadline or a transient database failure before the session transaction starts, password login, magic-link verification, and i…
  - First step: Synthetic typed failures exercised both 503 cases, ambiguous and unrelated error propagation, and the one-time credential outcomes. The customer accounts Jest suite passed with 979 tests and one existing skip.
- [ ] #12747 fix(customeraccounts): use selected organization for customer user creation (12736) — risk high · priority high · issues #12736 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12747#issuecomment-7768070205)
  - Why: labelled qa-batch-check
  - What changed: packages/core/src/modules/customeraccounts/lib/adminOrganizationScope.ts: In resolveAdminTargetOrganization, when requestedOrganizationId is omitted, resolve the target organization via resolveAuthorizedOrganizationIdForRequest({ container…
- [ ] 👤 #13038 fix(customeraccounts): preserve portal passwords on email confirmation — risk high · priority high · issues #12819 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Preserve the existing portal password when a customer verifies a changed sign-in email, including when a client supplies the optional signup password field. Keep initial signup password setup and the dedicated password reset flow available…
  - First step: Local Jest: 49 tests passed across 6 focused suites for email verification, token scope, password reset, and staff email changes. The test runner mapped the Vault workspace import to checked-out source.
- [ ] #13192 fix(customeraccounts): rate limit portal login before tenant resolution — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/13192#issuecomment-7909696862)
  - Why: labelled qa-batch-check
  - What changed: POST /api/customeraccounts/login resolved the tenant/organization (resolveTenantContext, 1-2 DB lookups) and returned its distinct TenantResolutionError responses (400 "Organization not found", 400 tenant mismatch, 404 "This domain is not…
- [ ] #13202 fix(customeraccounts): revoke the JWT's session on portal logout — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/13202#issuecomment-7917373409) (3×P0)
  - Why: labelled qa-batch-check
  - What changed: POST /api/customeraccounts/portal/logout only revoked the session named by the customersessiontoken cookie. A client authenticated with only Authorization: Bearer or the customerauthtoken cookie got 200 { ok: true } while its CustomerUserS…
  - First step: Log in to the customer portal. Copy the customerauthtoken cookie value (the JWT).
- [ ] #13412 fix(portal): report the password outcome after email verification (13388) — risk high · priority high · issues #13388 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: The customer email verification endpoint adds passwordSet to successful responses. It reports whether the verification transaction set the submitted password. The portal uses that result for the confirmation copy. A response from an older…
  - First step: Local Jest passed 72 synthetic tests across seven suites, including the shared portal form, verification, signup, reset and the portal and tenant-scope guards. The test runner used temporary source aliases for two missing workspace builds.
- [ ] 👤 #13583 fix(customeraccounts): require HMAC origin proof before domain activation (8977) — risk high · priority high · issues #8977 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: DomainMappingService.healthCheck() now requires both result.ok && result.originHeaderPresent before calling activate(). When ok is true without valid origin proof, it refuses activation, retries across the existing schedule, transitions to…
  - First step: jest on domainHealthCheck.test.ts, domain-mappings.route.test.ts, domain-mappings.rbac.test.ts, domain-tenant-continuation.test.ts: 4 suites, 89/89 passed (2.358 s)
- [ ] 👤 #13788 fix(customeraccounts): open customer users from the selected organization (5577) — risk high · priority high · issues #5577 · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Supersedes 9089
- [ ] 👤 #14036 fix(customeraccounts): retry user deletion cleanup (13309) — risk high · priority high · 🗄 migration · issues #13309 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14036#issuecomment-7991905346)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Supersedes 13427 Fixes 13309
- [ ] #14625 fix(customeraccounts): scope admin users-invite and demo-accounts to authorized organization (14620) — risk high · priority high · issues #14620 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Resolve the target organization via resolveAdminTargetOrganization (lib/adminOrganizationScope.ts) in GET/POST/DELETE /api/customeraccounts/admin/users-invite and GET /api/customeraccounts/admin/demo-accounts instead of hardcoding auth.org…
  - First step: yarn workspace `@open-mercato/core` test --runTestsByPath src/modules/customeraccounts/api/admin/tests/users-invite.route.test.ts src/modules/customeraccounts/api/admin/tests/users-invite-list.route.test.ts src/modules/customeraccounts/api…
- [ ] #14712 fix(customeraccounts): re-verify password session proof under row lock on portal login (14644) — risk high · priority high · issues #14644 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14712#issuecomment-8163337792)
  - Why: labelled qa-batch-check
  - What changed: Closes the race condition in customer portal password sign-in where a login authenticated with the old password could finish creating a valid session after a concurrent password change (or session revocation) had already committed and stam…
- [ ] 👤 #12964 feat(customeraccounts): list module-declared portal features in the role editor — risk high · priority medium · steps: PR description
  - Why: merged with needs-human-qa; qa-approved has no qualifying human grant
  - What changed: The portal role editor (/backend/customeraccounts/roles/[id]) renders a hard-coded PORTALFEATURES list, so a portal feature contributed by any other module can't be seen or toggled there. It can only be granted through defaultCustomerRoleF…
  - First step: npx jest src/modules/customeraccounts (packages/core): 137 suites, 1379 passed, 28 skipped.
- [ ] #13279 fix(customeraccounts): guard and audit portal user and role admin writes (11201) — risk high · priority medium · issues #11201 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13279#issuecomment-7869527252)
  - Why: labelled qa-batch-check
  - What changed: Let administrators audit portal user and role changes and let extensions enforce their policies on all six writes.
- [ ] #13621 fix(customeraccounts): initialize and fall back portal user optimistic-lock version (13618) — risk high · priority medium · issues #13618 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Newly created portal users persisted updatedat = NULL because CustomerUser.updatedAt declared only onUpdate, so the admin user list and detail endpoints returned updatedAt: null and the detail page omitted the x-om-ext-optimistic-lock-expe…
  - First step: Unit tests (yarn workspace `@open-mercato/core` test --runTestsByPath ...): 6 suites, 90 tests passed, including new customerUserVersion.test.ts and new legacy/monotonic lock cases in optimistic-lock.test.ts, change-email.route.test.ts, an…
- [ ] #14152 fix(customeraccounts): reindex and purge search entries on role mutations (14147) — risk high · priority medium · issues #14147 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14152#issuecomment-7988287701)
  - Why: labelled qa-batch-check
  - What changed: Backoffice admins creating, updating, or deleting portal roles (customeraccounts:customerrole) previously saw stale search state: newly created roles did not appear in global search until a manual queryindex reindex ran, and deleted roles…
- [ ] 👤 #14419 fix(customeraccounts): enforce caller privilege ceiling on portal user delete and role updates (13952) — risk high · priority low · issues #13952 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Enforces a wildcard-aware caller privilege ceiling when a non-Portal-Admin portal user manager deletes a colleague or replaces a colleague's roles, matching the existing role-assignment ceiling from 9121:
  - First step: Unit tests:
- [ ] #14421 fix(customeraccounts): reset failed-login counter after lockout expiry and admin unlock (13956) — risk high · priority low · issues #13956 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Prevents a single wrong password after an expired lockout (or after an admin unlock) from immediately re-locking a portal customer account for another 15 minutes:
  - First step: Unit tests:
- [ ] #13622 fix(customeraccounts): gate portal user CRM name lookups on view features (13619) — risk medium · priority low · issues #13619 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Staff members who hold customeraccounts.view without customers.companies.view or customers.people.view previously saw a spurious yellow "Access denied" flash message when opening /backend/customeraccounts/users/[id] for a portal user linke…
  - First step: Targeted unit tests: yarn workspace `@open-mercato/core` test --testPathPatterns='customeraccounts/backend/customeraccounts/users/\[id\]/testscustomeraccounts/tests/portalUrlHydration' — 6/6 suites, 53/53 tests passed.
- [ ] #14244 fix(customeraccounts): localize custom domain limit error in mutation guards (14237) — risk medium · priority low · issues #14237 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Closes 14237
  - First step: yarn workspace `@open-mercato/core` test src/modules/customeraccounts/data/tests/guards.test.ts src/modules/customeraccounts/api/admin/tests/domain-mappings.route.test.ts src/modules/customeraccounts/api/admin/tests/domain-mappings.rbac.te…
- [ ] #13557 fix(customeraccounts): report portal feature catalog errors through client telemetry — risk low · priority high · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Restore browser error reporting for failures while loading the module-declared portal feature catalog in the customer role editor. The existing client telemetry lint guard identifies the direct runtime call introduced by 12964. Use the exi…
  - First step: Exact current main e4a37d169b reproduced node scripts/check-client-telemetry.mjs failing on the one role editor call (exit 1).
- [ ] #14149 fix(customeraccounts): use underscored backend routes in search URLs (14146) — risk low · priority medium · issues #14146 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14149#issuecomment-7988173030)
  - Why: labelled qa-batch-check
  - What changed: Backoffice users clicking customeraccounts:customeruser or customeraccounts:customerrole results in global search previously navigated to non-existent hyphenated routes (/backend/customer-accounts/users/ and /backend/customer-accounts/role…
- [ ] #12634 fix(customeraccounts): make selected create-user roles clear (12419) — risk low · priority low · issues #12419 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: The Create Customer User dialog shows a checkmark beside each selected role. The checkmark follows the pressed state and reserves the same space in every role button so selections can be identified without relying on background color or mo…
  - First step: Three focused customer-users Jest suites passed (14 tests). The new test failed on the missing checkmark before the fix and covers independently selecting and clearing roles. Existing tests verify the create payload and organization switch…

**catalog**

- [ ] 👤 #11266 fix(pricing): surface provider resolution failures (11101) — risk high · priority high · issues #11101 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Storefront pricing now resolves the required Catalog provider directly. A missing registration or a provider initialization error follows the existing sanitized storefront error path. Successful requests use the same batched provider calls…
  - First step: Three added regressions failed on the prior implementation and passed with the change. The local focused gate passed 364 tests across 20 suites, including storefront selection and batching, route error responses, and Catalog writes without…
- [ ] 👤 #13021 fix(commerce): harden sales credit-memo locks, canceled quote conversion, catalog UoM guard, currency code changes, and customer tag nulls — risk high · priority high · issues #9840, #10022, #11069, #11454, #11610, #12840 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13021#issuecomment-7824592025)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Bundles five main-only commerce bug fixes authored by `@AHKSammich` across sales, catalog, currencies, and customers, reconciling all inherited review findings and aligning with current main:
- [ ] 👤 #13346 fix(catalog): keep public Omnibus promotion price when bulk or customer rules exist — risk high · priority high · issues #6418 · steps: PR description
  - Why: QA approval is stale or its tested head is unverified
  - What changed: Ensures bulk (minQuantity 1) and individualized (customerId, customerGroupId, userId, userGroupId) price rules — and promotional-kind overlays when a non-promotion price kind is configured — do not hide or corrupt the public Omnibus refere…
  - First step: Unit tests (12 suites, 364 tests passed via node ../../nodemodules/jest/bin/jest.js --runInBand in packages/core):
- [ ] 👤 #13598 fix(catalog): apply AI product price patches through price commands — risk high · priority high · issues #7505 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13598#issuecomment-7910573492)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: catalog.updateproduct and catalog.bulkupdateproducts validated input.price with validateProductPriceScope (currency check only) and then issued PUT /catalog/products with only title, subtitle, description, and isActive — dropping price sil…
  - First step: Layer: api-only (already shipped in this PR)
- [ ] 👤 #13723 fix(catalog): scope bulk delete to the full allowed organization set (7927) — risk high · priority high · issues #7927 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes 7927.
  - First step: Updated packages/core/src/modules/catalog/lib/tests/bulkDelete.test.ts (parent+child orgs + trim/dedupe + per-product cache invalidation, tenant-wide All orgs with isSuperAdmin: false + failJob on null org, missing-logEntry multi-org cache…
- [ ] 👤 #14364 fix(catalog): pass target organizationId to recordAccess.canRead in catalog read routes (14356) — risk high · priority high · issues #14356 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14364#issuecomment-8150300374)
  - Why: merged with needs-human-qa; qa-approved has no qualifying human grant
  - What changed: Three catalog read routes (product-media, prices/omnibus-preview, and prices/history) called recordAccess.canRead(E.catalog.catalogproduct, ...) without passing the target product's { organizationId } or configuring organizationScope on re…
- [ ] 👤 #13719 fix(catalog): preserve service category without category view permission — risk high · priority medium · issues #11217 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: backend/catalog/services/[id]/edit/page.tsx: preserve categoryName (and category.id fallback) from the service response; request both catalog.services.manage and catalog.categories.view in the single existing /api/auth/feature-check call (…
  - First step: yarn workspace `@open-mercato/core` exec jest --runInBand src/modules/catalog/tests/acl.test.ts "src/modules/catalog/backend/catalog/services/\[id\]/edit/tests/page.test.tsx" src/modules/catalog/components/services/tests/ServiceForm.test.t…
- [ ] 👤 #14113 fix(catalog): prevent option schema slug ReDoS and bound legacy metadata — risk high · priority medium · issues #13925 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: packages/core/src/modules/catalog/commands/products.ts: delegate slugifyCode to linear-time slugify from `@open-mercato/shared`/lib/slugify, preserving existing option code output verbatim (including internal repeated dashes, e.g. a---b -…
  - First step: Scoped Jest (NODEPATH=... jest --config packages/core/jest.config.cjs --runInBand on catalog/data/tests/, products.create.test.ts, products.update.test.ts, optionSchemaTranslations.test.ts): 12 suites passed, 264 tests passed (3.38 s).
- [ ] 👤 #14023 fix(catalog): reject invisible SKU formatting (13419) — risk high · priority low · issues #13419 · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Emergency Security Exception & backward-compatibility docs (blocker): Added spec .ai/specs/2026-12-22-catalog-sku-invisible-formatting-validation.md, unreleased client/operator upgrade note upgrade-notes/unreleased/2026-12-22-catalog-sku-i…
- [ ] 👤 #14394 refactor(catalog): migrate perfSeed onto shared perfSeed kit — risk high · priority low · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: mercato catalog seed-perf carried its own copy of the PRNG, option parsing, checkpoint state, bulk insert and encryption code. It now uses `@open-mercato/shared`/lib/perfSeed (14210). It thereby gains a PostgreSQL advisory lock, active ten…
  - First step: yarn build:packages, yarn generate, yarn build:packages, `@open-mercato/core` build & typecheck: pass.

**directory**

- [ ] 👤 #11620 fix(ai-assistant): scope API-backed reads by organization — risk high · priority high · issues #11496 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Apply the existing organization feature policy to feature-gated reads before the in-process AI operation runner invokes the handler. Reuse the request-bound scope and use the authenticated principal for entitlement checks across agent, MCP…
  - First step: Local runner. All 46 targeted AI tests, 12 feature-policy tests, and 47 directory scope tests passed. Package builds, registry generation, and typecheck passed.

**gateway_autopay**

- [ ] 👤 #11936 fix(gateway-autopay): stop sending unrecognized Autopay returns to the success page — risk high · priority high · steps: PR description
  - Why: QA approval is stale or its tested head is unverified
  - What changed: Autopay redirects the payer right after authorization and the signed return carries no status (only ServiceIDOrderIDHash), so GET /api/gatewayautopay/return decides from the canonical status it reads itself. It used to send every non-cance…
  - First step: tests/launch.test.ts: every unified status × {both addresses, none, missing cancelUrl}, unsafe stored address, escaped link rendering.

**api_keys**

- [ ] #12290 fix(apikeys): let apikeys add bind the key to an owner with --ownerEmail (12288) — risk high · priority high · issues #12288 · steps: PR description
  - Why: QA approval is stale or its tested head is unverified
  - What changed: mercato apikeys add always stored createdBy: null. The MCP server resolves an API key's ACL through its owning user (sessionUserId ?? createdBy in resolveApiKeyContext) and, since 8086, bounds the key's grants by that user's ACL, so every…
  - First step: yarn jest --config jest.config.cjs src/modules/apikeys in packages/core: 20 suites passed, 161 tests passed (5 skipped Postgres suites). The new test failed against the unchanged command and passes with the change.
- [ ] 👤 #14393 refactor(customers): migrate perfSeed onto shared perfSeed kit — risk high · priority low · [QA steps](https://github.com/open-mercato/open-mercato/pull/14393#issuecomment-8180494462)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Migrates packages/core/src/modules/customers/lib/perfSeed/ onto the shared `@open-mercato/shared`/lib/perfSeed kit (merged in PR 14210). Removes the duplicated prng.ts and replaces duplicated CLI option parsing, checkpoint/resume state, Ky…

**auth**

- [ ] 👤 #12377 fix(auth): read the module registry in ensureCustomRoleAcls under ESM — risk high · priority high · steps: PR description
  - Why: QA approval is stale or its tested head is unverified
  - What changed: ensureCustomRoleAcls(em, tenantId) and setupInitialTenant(em, options) fall back to the runtime module registry when the caller passes no module list. The fallback is a local helper that reads the registry with a lazy require() (packages/c…
  - First step: npx jest src/modules/auth/lib/tests/setup-app.registry-fallback.test.ts in packages/core: 3 passed. With the setup-app.ts change reverted: 1 failed (no role lookup without a module list), 2 passed.
- [ ] 👤 #12502 fix(auth): correct reset notification delivery and catalogue (12483) — risk high · priority high · issues #12483 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Staff password-reset lifecycle notifications default to in-app delivery. The request keeps sending the dedicated reset-link email. Operators can still enable lifecycle email through the per-type channel override. The delivery settings cata…
  - First step: Local focused Jest run covering the reset request and confirmation routes, eligibility, catalogue sync, settings API, and delivery subscriber. All 111 tests passed across six suites. The three new cases failed on the original declarations.
- [ ] 👤 #12984 fix(security): enforce record-lock target read access and sales widget document permissions — risk high · priority high · issues #8674 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12984#issuecomment-7839050475)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Bundled security access-control PR targeting main with backports to release/v0.10.x and release/v0.11.x:
- [ ] 👤 #13122 fix(security): harden record-lock force-release, RBAC null scope and 12984 follow-ups — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/13122#issuecomment-8011184105)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Follow-up PR addressing the Critical + High findings from static code review of merged PR 12984 (e705e643937e).
- [ ] 👤 #13152 fix(messages): narrow reassigned channel detail access and drop stale inbox state — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/13152#issuecomment-7848289028)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Narrow direct detail access after reassignment to another operator (packages/core/src/modules/communicationchannels/lib/channel-thread-access.ts): resolveChannelThreadAccess now denies channel-thread fallback (canAccess: false) whenever an…
- [ ] 👤 #13228 fix(core): repair queue inspection, account restoration, and discounted unit prices — risk high · priority high · issues #7400, #7965, #7972, #7973, #9914 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13228#issuecomment-7859756133)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Add an audited recent-job browser to Queue status with job state, attempts, timestamps and redacted details. Recognize verified tenant scope on event queue jobs and record the scoped identifiers of jobs returned by the inspector in its acc…
- [ ] 👤 #13270 fix(qa): resolve five QA bugs across RBAC, catalog price kinds, search reindex, deals, and CRM roles (9072, 8866, 7369, 9074, 8879) — risk high · priority high · issues #7369, #8866, #8879, #9072, #9074 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13270#issuecomment-7871289888)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Consolidated root-cause fixes, unit tests, and Playwright integration tests for 5 open QA bugs reported by `@Kapsik89`:
- [ ] #14060 fix(security): rate limit authenticated password confirmation (13195) — risk high · priority high · issues #13195 · steps: none written, see what changed
  - Why: labelled qa-batch-check
  - What changed: Supersedes 13337
- [ ] 👤 #14082 fix(auth): use a single target for user and role deletes (13255) — risk high · priority high · issues #13255 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Auth user and role DELETE endpoints (/api/auth/users, /api/auth/roles) now resolve a single canonical UUID target for superadmin/target authorization, tenant/organization scope checks, optimistic-lock mutation guards, lifecycle events, and…
  - First step: Local focused Jest (`@open-mercato/core`): 4/4 suites, 100/100 tests passed (delete-target.route.test.ts, users.route.test.ts, roles.route.test.ts, tenant-ownership-guards.route.test.ts).
- [ ] 👤 #13540 feat(auth): cache canonical staff grants behind a short opt-in TTL (2978) — risk high · priority medium · issues #2978 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Closes 2978 Source doc: .ai/specs/2026-12-21-staff-auth-cache.md
  - First step: 237 focused Jest tests passed across sessionIntegrity, authService, rbacService and shared server.
- [ ] 👤 #13697 feat(catalog): add catalog.pricing.view permission to hide prices — risk high · priority medium · 🗄 migration · issues #11670 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13697#issuecomment-7924059229)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Adds a dedicated catalog.pricing.view permission so stores can give copywriters or content agencies product read/edit access while hiding prices in both the API and backoffice UI. Previously, /backend/catalog/products, /backend/catalog/pro…
- [ ] #13750 fix(configs): resolve date & time settings polish inconsistencies (9626) — risk high · priority medium · issues #9626 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13750#issuecomment-7951677252)
  - Why: labelled qa-batch-check
  - What changed: Addresses all 5 items reported in 9626 against origin/main (3b5a850786):
- [ ] 👤 #14187 fix(auth): reserve module-declared role names and bind role sync to seeded roles (13885) — risk high · priority medium · 🗄 migration · issues #13885 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14187#issuecomment-8014583600)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Custom roles created by tenant role managers without auth.acl.manage previously could use any module-declared role name outside superadmin and admin (such as owner from warrantyclaims, manager from communicationchannels, or a replacement c…
- [ ] 👤 #14226 fix(auth): group IPv6 /64 prefixes and add per-account and recipient rate limits (13907) — risk high · priority medium · issues #13907 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14226#issuecomment-8097780454)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes IPv6 rate-limit evasion on staff sign-in and adds per-account sign-in throttling and per-recipient mail rate limits/budgets for password reset and magic-link flows.
- [ ] 👤 #14303 fix(auth): require all-organization access for tenant-wide settings writes (13902) — risk high · priority medium · issues #13902 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: An admin whose role is limited to one organization could still write tenant-wide settings, because those routes only checked that the feature was present. After this change, tenant-wide writes require that feature for every organization in…
  - First step: Unit: packages/core/src/modules/auth/lib/tests/tenantWideWriteAccess.test.ts plus updated route/command tests with unrestricted rbacService mocks.
- [ ] 👤 #14748 feat(agentorchestrator): add UI-defined agent authoring APIs, commands, and cockpit UI — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/14748#issuecomment-8199950778)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Completes Phases 2 and 3 of the UI-defined agents specification (following Phase 0 in 14328 and Phase 1 in 14716). Organization administrators with agentorchestrator.agents.author can now author, version, draft-test, publish, archive, and…
- [ ] #14018 feat(paymentgateways): declare ACL feature dependencies — risk medium · priority medium · issues #2165 · steps: none written, see what changed
  - Why: labelled qa-batch-check
  - What changed: Supersedes 13597
- [ ] #14021 feat(scheduler): declare ACL feature dependencies — risk medium · priority medium · issues #2167 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14021#issuecomment-7962014909)
  - Why: labelled qa-batch-check
  - What changed: Supersedes 13591
- [ ] #13864 fix(auth): report and retry assigned-role lookup failures — risk medium · priority low · [QA steps](https://github.com/open-mercato/open-mercato/pull/13864#issuecomment-7962016319)
  - Why: labelled qa-batch-check
  - What changed: Supersedes 9695
- [ ] #13060 fix(auth): restore the login background shapes with less paint work — risk low · priority low · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Restore the saturated login background and the large violet shape after 12664, with separate landscape and portrait layouts. Keep the panel static and token-driven. Five two-stop gradients per orientation paint only their own bounds so the…
  - First step: The panel and login branding Jest suites passed all 9 tests. The replacement patch applies cleanly to the current release/v0.11.x tip.

**ui**

- [ ] 👤 #12453 fix(ui): return cross-origin 401/403 responses to the caller — risk high · priority high · steps: PR description
  - Why: QA approval is stale or its tested head is unverified
  - What changed: QueryProvider replaces the global window.fetch with apiFetch (packages/ui/src/theme/QueryProvider.tsx:10-17), and the app template mounts it in the root AppProviders, so every fetch on backend and frontend pages goes through apiFetch. Ever…
  - First step: jest src/backend/utils/tests/api.cross-origin.test.ts in packages/ui: 3 passed. With api.ts from main: 2 failed (UnauthorizedError: {"error":"invalidapikey"} and ForbiddenError: Access denied: you are missing the required permission "x.y"……
- [ ] 👤 #13282 fix(ui): isolate saved CRM filters and undo history by workspace (11106) — risk high · priority high · issues #11106 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13282#issuecomment-7869519731)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Keep independent versions of a named filter such as “Follow up” on People, Companies and Deals. Show an undo action only after the backend resolves the current user, tenant and organization selection.
- [ ] #13563 fix(ui): show translated boolean labels in truncated table cells (8416) — risk high · priority medium · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Refs 8416. A translated badge could be cut off at 150px and reveal only true or false on hover. The shared table now allows up to 250px for ordinary boolean labels and reads the rendered text on overflow. Explicit hints, configured widths,…
  - First step: TC-UI-8416 exercises DataTable with Polish StatusBadge renderers. Both boolean cases failed before the patch. All three scenarios pass, including the metadata override.
- [ ] #14041 fix(ui): remove duplicate table view customization button (2035) — risk high · priority medium · issues #2035 · steps: none written, see what changed
  - Why: labelled qa-batch-check
  - What changed: Removes the duplicate three-dot (••• / "Customize columns") icon button that rendered in DataTable's right-hand header actions alongside the labeled Views switcher (ViewSwitcherDropdown), both of which opened the exact same PerspectiveSide…
- [ ] #14452 fix(ui): keep dialogs open when Escape closes a nested select or popup — risk high · priority medium · issues #9810 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Fixes 9810
  - First step: yarn workspace `@open-mercato/ui` test src/hooks/tests/useDialogKeyHandler.test.tsx — 20/20 passed.
- [ ] #13331 feat(ui): forward today to DateRangePicker and guard Today with min/max — risk high · priority low · issues #12134 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13331#issuecomment-7872080287)
  - Why: labelled qa-batch-check
  - What changed: DateRangePicker today prop (packages/ui/src/primitives/date-range-picker.tsx): Accepts optional today?: Date (defaults to undefined / browser clock for backward compatibility). Forwards today={today} to (highlighting today and opening on i…
- [ ] 👤 #13345 refactor(ui): share poll and SSE feed hooks for messages and notifications — risk high · priority low · issues #3626 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13345#issuecomment-7884048656)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Extracts shared core feed hooks for the messages and notifications bell hooks so the poll and SSE variants only own their transport wiring:
- [ ] #13106 fix(crm): preserve active edits when the form panel resizes — risk medium · priority medium · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Desktop resizing could unmount the Person v2 edit form while a stale-save dialog was open. The next form had a new identity, leaving the pending conflict on the previous form and losing the unsaved draft. The desktop layout now keeps the s…
  - First step: Focused layout and Person v2 Jest tests passed (28 tests). Both affected workspace typechecks and ESLint on the changed files passed.
- [ ] #13286 fix(ui): disable Cancel while AI mutation confirm is in flight (8860) — risk medium · priority medium · issues #8860 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13286#issuecomment-7869684087)
  - Why: labelled qa-batch-check
  - What changed: packages/ui/src/ai/parts/ConfirmationCard.tsx Added optional, backward-compatible confirming?: boolean prop to ConfirmationCardProps. Disabled Cancel (disabled={!canCancel}) and Escape (useAiShortcuts({ enabled: canCancel })) while confirm…
- [ ] #13330 fix(ui): dismiss the organization switcher before opening notifications (9433) — risk medium · priority medium · issues #9433 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13330#issuecomment-7873875103)
  - Why: labelled qa-batch-check
  - What changed: Opening notifications while the organization picker is expanded can leave the picker above the notification tabs. This reproduced in Chromium in the full development app on main and v0.9. The original component-only harness missed it.
- [ ] #12298 fix(ui): no button nested in a button in the advanced filter multi-value picker — risk medium · priority low · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Opening the value picker of an advanced filter rule that uses a multi-value operator (isanyof, isnoneof, …) renders a inside a . Each option is a that contains the Checkbox primitive, and the primitive is a Radix checkbox, so it also rende…
  - First step: A new regression test in AdvancedFilterBuilder.test.tsx checks that the option is aria-selected, contains no nested button and shows the checked indicator. The test fails without the fix.
- [ ] #14025 refactor(ui): consolidate NumberInput locale serialization (8557) — risk medium · priority low · issues #8557 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: CrudForm's NumberInput substituted the locale decimal separator in two places: once when serializing the initial or reloaded value, and again after ArrowUp/ArrowDown stepping. Both now call a single module-local formatForLocaleInput(value,…
  - First step: yarn build:packages: pass
- [ ] #12666 fix(attachments): submit Edit attachment metadata dialog on Cmd/Ctrl+Enter (12433) — risk low · priority medium · issues #12433 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Pressing Cmd+Enter / Ctrl+Enter inside the Edit attachment metadata dialog now saves the form, from any field including Tags and the Assignments inputs. This matches the sibling Upload attachment dialog and the repo-wide dialog rule (Cmd/C…
  - First step: New packages/ui/src/backend/tests/AttachmentMetadataDialog.submitShortcut.test.tsx renders the real TagsInput inside a minimal form mock:

**shared**

- [ ] 👤 #12458 feat(webhooks): enforce source-specific replay windows — risk high · priority high · issues #10921 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12458#issuecomment-7732805755)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Module-defined webhook sources can opt into a per-source replay window for a timestamp authenticated by their existing verifier. Invalid, missing, expired, or too-far-ahead timestamps are rejected before receipt creation or dispatch. Exist…
- [ ] 👤 #12616 fix(shared): evaluate each app module once in CLI and worker processes (8634) — risk high · priority high · issues #8634 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Before this PR, CLI, worker and scheduler processes compiled each generated registry into its own esbuild bundle: modules.cli, di, command-loaders, entities, …, plus src/modules.ts and src/di.ts. An app module reached from several registri…
  - First step: packages/shared: full jest 6010 passed. Bootstrap suites 19/19 (113 tests) and generatedCacheRecovery 5/5 pass after the review fixes. tsc --noEmit clean.
- [ ] 👤 #13562 feat(shared): pass request context to CRUD list transforms — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/13562#issuecomment-7942526862)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Supersedes 12498
- [ ] 👤 #13594 fix(shared): bundle image, font and stylesheet imports in CLI/worker bootstrap (12430) — risk high · priority medium · issues #12430 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13594#issuecomment-7913075090)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes 12430

**example**

- [ ] 👤 #12503 fix(webhooks): scope outbound delivery and bound response reads — risk high · priority high · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Tracking plan: .ai/runs/2026-12-14-webhook-scope-12503.md Status: complete
- [ ] 👤 #12786 fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes — risk high · priority high · 🗄 migration · issues #8070, #8950, #9145, #9146, #10913, #10923, #11491 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12786#issuecomment-7776949713)
  - Why: QA approval is stale or its tested head is unverified
  - What changed: Consolidates 11 maintainer-approved reworks covering security, concurrency, data sync, catalog, and test stability. The security exceptions granted by `@pkarw` on 2026-12-16 are recorded under upgrade-notes/security-exceptions/. Contributo…
- [ ] 👤 #12999 fix(platform,auth,cli): bundle 5 auth quota, encryption, command-recovery, CLI, and Vite security fixes — risk high · priority high · issues #10195, #10926, #12665, #12858, #12859 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12999#issuecomment-7820999632)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Bundles 5 open main-only (no backport) maintenance PRs across platform security, authentication, encryption, CLI startup, and dependency patching:
- [ ] 👤 #14228 feat(shared): add central enricher presence guard and post-commit write invalidation (14136) — risk high · priority medium · 🗄 migration · issues #14136 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Implements the central opt-in empty-scope presence guard (ResponseEnricher.presenceGuard) and automatic post-commit write invalidation for response enrichers specified in 14143:
  - First step: Builds & static checks:
- [ ] #13110 fix(example): keep dashboard task controls within narrow cards — risk low · priority medium · issues #13084 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13110#issuecomment-7853352240)
  - Why: labelled qa-batch-check
  - What changed: Fixes 13084. The dashboard task input wrapper retains its intrinsic minimum width, pushing the Add button beyond narrow widget cards. Allow that wrapper to shrink beside the button in both the Example app and the create-app template. Keybo…

**.gitignore**

- [ ] 👤 #12513 feat(storage): add pluggable storage providers, cross-module storage API, and Enterprise cloud drivers — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/12513#issuecomment-7701161459)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Implements the Pluggable Storage Providers architecture specified in .ai/specs/2026-12-08-pluggable-storage-providers.md (Refs 11994).
- [ ] 👤 #10077 feat(storefront-ui): add the storefront design system package — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/10077#issuecomment-7803473585)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: The storefront app spec (.ai/specs/2026-08-14-storefront-app.md) and ADR-8 of the ecommerce roadmap reserve a small, budgeted `@open-mercato/storefront-ui` package for the reference storefront. Neither the package nor apps/storefront exist…
- [ ] 👤 #13489 feat(apm): add lightweight Enterprise APM module — risk high · priority medium · 🗄 migration · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Adds the opt-in commercial Enterprise Application Performance Monitoring (APM) module (packages/enterprise/src/modules/apm), giving installation superadmins real-time visibility into request latency/SLO percentiles, error rates, runtime ca…
  - First step: Builds & codegen (OMENABLEENTERPRISEMODULES=true OMENABLEENTERPRISEMODULESAPM=true TURBOENVMODE=loose): yarn build:packages (pre & post generate), yarn generate, OMSKIPNEXTBUILDTYPECHECK=1 yarn build:app — passed.

**cli**

- [ ] 👤 #12549 fix(queue): address nine scheduler and queue readiness findings — risk high · priority high · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/12549#issuecomment-7709380176)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Addresses QD-01 through QD-09 from the Open Mercato 1.0 readiness review.
- [ ] 👤 #12612 fix(shared): stop duplicate command registration from crashing CLI and worker processes (8634) — risk high · priority high · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: In CLI, worker and scheduler processes, dynamicLoader compiles every generated registry into its own esbuild bundle with app sources inlined. When an app module's di.ts, cli.ts or setup.ts imports a file from commands/, that file is evalua…
  - First step: New regression test dynamicLoader.duplicateCommandRegistration.test.ts compiles a fixture app with the real compileAppSourceFile and runs it in a separate Node process against the real registry with NODEENV=production. On the previous regi…
- [ ] 👤 #12866 fix(cli): confirm and scope destructive reset operations — risk high · priority high · issues #11154 · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Tracking plan: .ai/runs/2026-12-16-maintenance-operator-reset-basket-fd05.md Source doc: .ai/specs/2026-12-15-destructive-database-reset-confirmation.md Status: complete
- [ ] 👤 #12967 feat(auth): revoke staff and customer sessions in bulk — risk high · priority high · issues #12665 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Add mercato auth revoke-all-sessions for defensive incident response. Operators select --tenant or --all. The command deletes staff session rows, soft-deletes customer session rows for enabled customer accounts, and advances customer JWT c…
  - First step: yarn build:packages and yarn generate passed.
- [ ] 👤 #13063 fix(cli): redact production bootstrap credentials and command diagnostics — risk high · priority high · issues #7822 · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Preserve actual bootstrap passwords in non-production mercato init summaries. In production, retain the existing hidden owner marker and mask derived admin/employee passwords; integration-test mode always uses [redacted]. Redact secret-bea…
- [ ] 👤 #13109 fix(sales): preserve document currency for items and shipping charges — risk high · priority high · issues #11223, #13082 · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes 11223. Fixes 13082.
- [ ] 👤 #12706 feat(runtime): bound deferred shutdown hooks and run on CLI exit (12705) — risk high · priority medium · issues #12705 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12706#issuecomment-7764438545)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Modules that buffer data in memory and flush on process exit (such as call-home outboxes and Enterprise APM windows) previously faced two gaps in registerDeferredShutdownHook (packages/shared/src/lib/runtime/deferred-shutdown.ts): hooks we…
- [ ] 👤 #13405 fix(cli): include plain and legacy per-method API files in the OpenAPI spec (11965) — risk high · priority medium · issues #11965 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13405#issuecomment-7878757410)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes 11965
- [ ] 👤 #13569 fix(customers): keep CRM results current and avoid repeated reads (13566) — risk high · priority medium · issues #13566 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13569#issuecomment-7913011553)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: CRM operators keep the latest pipeline stages, email threads and filtered results when earlier requests finish late. Currency choices reload after cache eviction. Typing in the deal board updates the input immediately and uses one settled…
- [ ] 👤 #13436 refactor(cli): decompose command and registry processing (3623) — risk high · priority low · issues #3623 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13436#issuecomment-7883900299)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Extract private CLI command routing, initialization and built-in registration while keeping the public command paths and help intact. Split registry expression resolution and per-module processing while preserving generated import order an…
- [ ] 👤 #12240 fix(cli): make the production startup lock path configurable (12065) — risk medium · priority medium · issues #12065, #12465 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: mercato server start accepts OMSERVERSTARTLOCKPATH as an absolute file path. On a read-only application filesystem, operators can point it at a writable, instance-local directory that supports hard links. The startup lock, temporary files,…
  - First step: Local CLI and startup-lock Jest suites passed, 128 tests. Coverage includes the production start handler, relative and empty settings, stale takeover, refusal of a second live owner, and cleanup.

**audit_logs**

- [ ] 👤 #12554 fix(crud): remediate 12 CRUD, query, export, pagination, and command-recovery findings from 1.0 review — risk high · priority high · issues #11762, #11849, #12276 · steps: PR description
  - Why: merged with an unresolved failed QA verdict
  - What changed: Remediates all 12 CRUD, query, export, pagination, and command-recovery findings (CRUD-01 through CRUD-12) from the Open Mercato 1.0 review in a single PR, with targeted unit tests for every finding and live browser/API QA evidence.
  - First step: Unit tests (local mode, Node 24):
- [ ] #11442 fix(auditlogs): clarify undo history and operation feedback — risk high · priority medium · issues #8865, #8874 · steps: none written, see what changed
  - Why: labelled qa-batch-check
  - What changed: Closes 8865 Closes 8874 Source doc: .ai/specs/2026-11-04-issue-8200-audit-row-identification.md
- [ ] 👤 #12976 fix(csv): preserve regional export fields with an explicit separator — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12976#issuecomment-7814231831)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Tracking plan: .ai/runs/2026-12-17-csv-regional-export-11951.md Status: automated CSV delivery/review complete; exact-head hosted CI settled; fresh native approval and human spreadsheet QA remain
- [ ] 👤 #13627 feat(sales): accept imported invoices as the source system issued them — risk high · priority medium · issues #7336 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13627#issuecomment-7912985959)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Supersedes 9641 Credit: original implementation by `@mikolajbogusz-they`.
- [ ] 👤 #14248 fix(sales): strip payment and shipping provider secrets from snapshots and audit logs (13924) — risk high · priority medium · 🗄 migration · issues #13924 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14248#issuecomment-8097717057)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Previously, Stripe secretKey and webhookSecret fields entered on a Sales payment method (SalesPaymentMethod.metadata.providerSettings) were stored unmasked, copied wholesale into paymentMethodSnapshot on every Sales order and quote (includ…

**cart**

- [ ] 👤 #12567 fix(cart): require the buyer's own session for an identified cart on /api/cart/current — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/12567#issuecomment-7731476751)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Today any request that presents a cart's X-Cart-Token reaches the cart, even when the cart belongs to a signed-in buyer. One anonymous GET /api/cart/current with a kept token (a shared workstation or kiosk after logout) re-identifies the b…
- [ ] 👤 #12746 feat(cart): resolve buyer identity for trusted carts and seed pay-link carts with a fixed line price — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/12746#issuecomment-7772654222)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: A trusted cart.create (a pos, paylink, agent or api cart made by a server principal) that names a buyer used to store only the customerId it was given: no company, no customer groups, no price kind. A wholesale buyer's cart therefore price…
- [ ] 👤 #12950 feat(cart): checkout seam on cartService — attempt fence, request-based lock, checkout view, sales snapshot and conversion line map — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/12950#issuecomment-7806378489)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Checkout needs one in-process seam on cartService to start, price, convert and recover a checkout session. Before this PR, cartService only had lock, unlock and markConverted, keyed by session id. After it:
- [ ] 👤 #13020 feat(cart): admin cart API — list, detail and forced re-price — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/13020#issuecomment-7817485542)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Staff get three cart routes (spec §10.2, K6, D-R5-CA4):
- [ ] 👤 #13232 fix(qa): resolve five QA bugs across staff search, cart pricing/promotions, and agent i18n (7018, 7879, 7710, 7709, 5979) — risk high · priority medium · issues #5979, #7018, #7709, #7710, #7879 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13232#issuecomment-7860116342)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes five verified open QA bugs reported by `@droalina` in one PR, with unit tests and Playwright integration tests covering every scenario:
- [ ] 👤 #13312 feat(cart): proposal carts — author, reject, expire and purge — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/13312#issuecomment-7872994767)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: A staff principal holding cart.proposals.author can author a proposal cart for a buyer's basket (cart.proposal.create). It is priced and scope-checked as that buyer through a server-owned buyerContext, never as the author. The buyer side o…
- [ ] 👤 #13348 feat(cart): purchase-approval gate in cart.lock and live requiresApproval — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/13348#issuecomment-7876530706)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Live requiresApproval (§9a.1, §9a.2). Every command that changes Cart.totals (lines add/update/remove/bulkAdd, promotions apply/remove, reprice, merge, lock) recomputes requiresApproval in the same totals phase, from fresh group terms, on…
- [ ] 👤 #13852 feat(cart): request purchase approval for a cart and keep it in step with the cart lifecycle — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/13852#issuecomment-7952295459)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Part of 13851 Tracking plan: .ai/runs/2026-12-22-r5-ca7-cart-request-approval/PLAN.md Tracking run folder: .ai/runs/2026-12-22-r5-ca7-cart-request-approval/ Source doc: .ai/specs/2026-08-14-cart-module.md Status: complete
- [ ] 👤 #14020 feat(checkout): select delivery and payment with server-priced quoted totals and delivery promotions (B.3) — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/14020#issuecomment-7963920325)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: The buyer selects a delivery method at a price the server works out, with the delivery promotion applied. Every delivery option shows costGross and deliveryDiscount. The session gets the full quotedtotals, again when the buyer enters revie…
- [ ] 👤 #14109 fix(cart): keep free gift line quantities synced with promotion evaluations (13920) — risk high · priority medium · issues #13920 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: On every promotion evaluation, buildPromotionsEffectsPhase now reconciles kept ADDFREEITEM gift lines (origin === 'promotion') against the current promotion effect so their quantity, zeroed free-unit pricing fields, and lineTotals stay in…
  - First step: Local Jest (lean scoped):
- [ ] 👤 #14191 feat(cart): admin cart list and detail pages — risk high · priority medium · issues #8415, #8416, #8555 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14191#issuecomment-8009073939)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Staff get two backend pages for carts, built on the API that is already on main:
- [ ] 👤 #14402 feat(cart): add detail page injection spots for actions and sections — risk high · priority medium · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Refs 8421 (cart detail page portion — keeps 8421 open for the assisted-selling conversation detail page, matching 13535).
  - First step: yarn build:packages && yarn generate && yarn build:packages — passed (135/135 tasks; both spots emitted as FROZEN detail hosts in cart UMES module facts)

**enterprise**

- [ ] 👤 #12607 fix(ci): classify agent pricing tables in RLS inventory and generate design registry before tests — risk high · priority high · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes two main CI breakages that turn every merge-queue PR red.
- [ ] 👤 #12650 fix(rls): unblock OSS and standalone tenant tables (12648) — risk high · priority high · issues #12648 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12650#issuecomment-7734539124)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: An OSS contributor can add a tenant table and refresh the inventory in packages/shared. The built-in snapshot includes tables from disabled modules that may still exist in a deployment. CI compares the snapshot with the current MikroORM me…

**payment_gateways**

- [ ] 👤 #12655 fix(paymentgateways): keep partial captures refundable after cancellation (8225) — risk high · priority high · issues #8225 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: When a provider reports cancellation after funds have been captured or reserved, keep the payment's existing unified status and ledger amount. A partial capture stays refundable. Polling returns the retained status, and webhook reconciliat…
  - First step: Local runner. Six focused Payment Gateways suites passed (192 tests), covering status locking, polling, webhook and status routes, and state transitions.
- [ ] 👤 #14242 fix(paymentgateways): validate reconciliation refund amount and surface field errors (14235) — risk high · priority medium · issues #14235 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14242#issuecomment-8025448059)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes malformed decimal refund amounts (such as abc or 12,5,0) in capture reconciliation returning an uncaught HTTP 500 (Error: [internal] Invalid decimal value) instead of a structured HTTP 422 field validation error, and surfaces localiz…
- [ ] 👤 #14302 fix(paymentgateways): cap refunds at the captured amount (13996) — risk high · priority low · 🗄 migration · issues #13996 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14302#issuecomment-8031248513)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Staff refunds on a captured payment could add up to more than was captured. Captures already reserve against a remaining open amount; refundPayment passed the requested amount straight to the provider. After this change each refund is rese…

**availability**

- [ ] 👤 #12772 fix(commerce,wms): group 12 checkout, sales, catalog, availability, and WMS bug fixes — risk high · priority high · issues #4699, #7749, #7903, #9248, #11047, #11148, #11336, #11352, #11353, #11605, #11979, #12068 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12772#issuecomment-7773186728)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Groups 12 validated, still-relevant OSS Commerce & WMS bug fixes from open open-mercato-maintenance[bot] PRs into one cohesive, conflict-free PR against origin/main (c03503e75f) with zero database migrations, zero enterprise-only files, an…
- [ ] 👤 #12744 feat(availability): add the reservation hold table and make 'checkout' a system-only wms reservation source — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/12744#issuecomment-7771787015)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Adds the availabilityreservations hold table (spec §5.3) and makes 'checkout' a wms reservation source type that only availability may write. The public wms.inventory.reserve refuses sourceType: 'checkout', and .release and .allocate refus…
- [ ] 👤 #12975 feat(availability): reserve and release checkout stock holds through the wms reservation gate — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12975#issuecomment-7819646147)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: availability.reserve / availability.release (new commands, not undoable). reserve writes the hold row first (D-R5-AV1), runs the wms gate, then stores the final per-line outcomes and the wms row ids, all in one transaction. A shortfall rol…
- [ ] 👤 #13108 feat(availability): commit checkout holds into order reservations and alert ops when an order's stock is lost — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/13108#issuecomment-7842906661)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Step AV2b of .ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md. Prerequisites (merged): AV2a 12975, AV1 12744, WS1 12775, 13011 (order demand lock, requiredQuantity, partial release). Part of 13099 Tracking plan: .ai/runs/2026-12-…
- [ ] 👤 #13243 fix(qa): resolve five QA UI issues across deals pipeline, sales, e-commerce headers, and messages (12421, 12420, 12078, 11810, 11809) — risk high · priority medium · issues #11809, #11810, #12078, #12420, #12421 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13243#issuecomment-7863656845)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Resolves five open QA-reported UI issues filed by `@droalina` in one PR, with unit tests and Playwright integration tests covering all five scenarios:
- [ ] 👤 #13266 fix(qa): fix child-org deal tasks, Windows recovery/CLI exit, availability pickers, and catalog table spots (11959, 9308, 9268, 12079, 11671) — risk high · priority medium · issues #9268, #9308, #11671, #11959, #12079 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13266#issuecomment-7865213879)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Resolves 5 open droalina-reported QA issues in one consolidated main PR:
- [ ] 👤 #13315 feat(availability): expire abandoned checkout holds and reconcile them with wms reservations — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/13315#issuecomment-7873875994)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Adds the two availability background jobs of spec §10, each scheduled once per tenant:

**core**

- [ ] 👤 #12788 fix(core,storage-s3): rework warranty portal permissions, translation undo reindex, message email auth, and S3 credential isolation — risk high · priority high · 🗄 migration · issues #8328, #9017, #9101, #9110, #9112 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12788#issuecomment-7777586182)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Reworks and consolidates four maintainer-approved (`@pkarw`) security and data-integrity fixes cleanly onto main (Supersedes 9600 / 9683 / 9690 / 9793), resolving all prior review blockers, major/minor findings, and integration fixture gap…
- [ ] 👤 #12951 fix(promotions): re-cancel a blocked revival after a live status change and keep one refusal notification per order — risk high · priority high · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/12951#issuecomment-7806860231)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: When staff revive a cancelled order whose usage can no longer be reinstated (for example its single-use code is now held by another order), PR1c cancels the order again as a system actor and tells staff. Two gaps from the 12564 review rema…
- [ ] 👤 #12981 fix(commerce): bundle 6 catalog, promotions, sales, and payment-gateway fixes — risk high · priority high · issues #8276, #11002, #11499, #11806, #11807, #12691 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12981#issuecomment-7814221142)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Bundled release/v0.11.x commerce bug-fix PR combining 6 open PRs across catalog, promotions, sales, and paymentgateways, with all existing review findings resolved.
- [ ] 👤 #13000 fix(core,wms,ai): bundle 4 proposal deal facts, label write scope, catalog-WMS delete locks, and order credit fixes — risk high · priority high · issues #8406, #12059, #12070, #12791 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13000#issuecomment-7831931570)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Main-only bundled maintenance PR (no backport labels; all 4 source PRs and linked issues target main only) combining 4 fixes across Enterprise AI, CRM, WMS/Catalog, and Customer Groups, with automated source/CI qualification complete:
- [ ] 👤 #13029 fix(inbox): restore shared channel visibility and check action permissions — risk high · priority high · 🗄 migration · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Show eligible inbound messages from unassigned channel conversations in Inbox and All. Store read, archive, and delete state per operator while keeping recipient permissions separate. Authorize Inbox Ops execution using the normalized acti…
  - First step: The main port retains the transaction and event guards on action edits and moves the imported Inbox Ops cases to TC-INBOX-017. It carries the Messages migration, snapshot, PostgreSQL suites, API fixtures and spec, and registers the scoped…
- [ ] 👤 #13383 fix(promotions,sales,catalog): guard undo against stale state and history loss (8873) — risk high · priority high · issues #8873 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13383#issuecomment-7884558427)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Guards create and update undo handlers across promotions, sales, and catalog so stale or destructive undo replays return 409 instead of silently succeeding, reactivating deactivated codes, wiping redemption history, or recreating removed r…
- [ ] 👤 #13451 fix(di): scope cached bootstrap encryption to the current request (2963) — risk high · priority high · issues #2963 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13451#issuecomment-7886394209)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes 2963
- [ ] 👤 #13576 fix(inboxops): preserve incoming orders and make proposal retries safe (13568) — risk high · priority high · issues #13568 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: AI Inbox could discard distinct orders, select the wrong customer or shipment, or repeat a completed operation after a later step failed. This batch keeps the reviewed data and the executed changes aligned through intake, review, form edit…
  - First step: The merged commit passed 720 focused tests across 69 suites and all 13 database tests separately on disposable PostgreSQL 16 using a local adapter for Testcontainers. Both PostgreSQL races verify that only one competing form gets the reser…
- [ ] 👤 #14106 fix(customer-groups): audit and undo admin writes — risk high · priority high · issues #6728 · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Routes customer group create/update/delete, customer group membership add/update/remove, commercial terms upsert, and group priority reordering through undoable commands on the command bus so every write is recorded in the action log and c…
- [ ] 👤 #12743 feat(customergroups): add the credit account admin API, ledger and audited limit and hold updates — risk high · priority medium · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Operators get the staff credit-account API: list, detail, provisioning, limit and hold updates, and a read-only ledger, behind three new ACL features (customergroups.credit.view, .manage, .adjust). A limit or hold change runs the audited,…
  - First step: validation.commands (local, turbo --force): build:packages, generate, i18n checks, typecheck, lint and build:app pass. yarn test failures are all outside customergroups: Polish-locale formatting (passes with LANG=enUS), timing tests under…
- [ ] 👤 #12745 feat(customergroups): add purchase approvals with two decision slots, compare-and-set transitions and hourly expiry — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/12745#issuecomment-7798180949)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: B2B buyers whose group terms require approval will need a purchase approval before checkout (cart CA7). This PR adds the record and the service behind that, in customergroups: CustomerPurchaseApproval with a buyer slot and a merchant slot,…
- [ ] 👤 #12766 feat(promotions): make delivery-method rules and delivery discounts authorable — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12766#issuecomment-7775584714)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Admins can author a Delivery method rule and a Delivery discount benefit in the promotion tree builder. promotionsService.evaluate() resolves DELIVERYDISCOUNT on the gross delivery charge when an in-process caller passes deliveryMethodCode…
- [ ] 👤 #12952 feat(customergroups): add undoable manual credit adjustments — risk high · priority medium · issues #8820 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Operators can now post a signed manual adjustment to a customer's credit account: POST /api/customergroups/customer-groups/credit-accounts/:id/adjust with { amount: MoneyInput, note, idempotencyKey? }, behind customergroups.credit.adjust.…
  - First step: As admin, POST an adjustment of +150 on a company's account; the ledger shows it and the list shows exposure 150.
- [ ] 👤 #12974 feat(customergroups): add staff and portal purchase-approval routes — risk high · priority medium · issues #8303 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12974#issuecomment-7817483063)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Staff and portal users get API routes for CG6's purchase approvals:
- [ ] 👤 #13134 feat(customergroups): add a credit tab to customer person and company pages — risk high · priority medium · issues #8419 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: A "Credit" tab on the customer person and company detail pages (customergroups.injection.credit-panel on detail:customers.person:tabs and detail:customers.company:tabs, gated by customergroups.credit.view). It lists the customer's credit a…
  - First step: As admin, open a company with no account: the Credit tab shows the empty state; create EUR 1000.
- [ ] 👤 #13170 fix(qa): resolve five QA bugs across warranty claims, UI, catalog, staff, and audit logs (13083, 12223, 12083, 11972, 11909) — risk high · priority medium · issues #11909, #11972, #12083, #12223, #13083 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13170#issuecomment-7863589882)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes 5 verified open QA bugs reported by `@droalina` in one batch PR, with unit tests and Playwright integration tests covering every scenario:
- [ ] 👤 #13242 fix: resolve five QA issues in CRM and commerce — risk high · priority medium · issues #8822, #8862, #8876, #9076, #9082 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13242#issuecomment-7862851619)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Register the hourly purchase approval expiry schedule for existing tenants. Keep the existing schedule and its enabled state when one is already present. Preserve later default-tax-rate changes across undo and redo. Audit displaced default…
- [ ] 👤 #13285 feat(customers): CRM relationship health (7700) — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/13285#issuecomment-7869701994) (1×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: People and companies get an optional, tenant-configurable relationship health classification (relationshipHealth), stored natively, encrypted with a lookup hash, filterable in both lists, and bridged to the existing company custom field re…
  - First step: P0: On existing tenant data, run the legacy relationship-health encryption upgrade and verify values, organization boundaries, definition caches and query-index refresh. Force a record refresh failure: telemetry must report customers.relat…
- [ ] 👤 #13351 feat(customergroups): notify staff of refused credit and audit credit exposure daily — risk high · priority medium · issues #8819 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: When a credit reservation is refused because the limit would be exceeded, staff get one in-app notification, customergroups.credit.limitexceeded. It goes to the company's account manager, or, when there is none, to staff in the organizatio…
  - First step: Card gate: customer-groups unit 974, PG 80, typecheck. Core compat/eligibility/decoupling 508. Docs registry 7/7. Coupling, money and i18n checks pass. db:generate shows no customergroups changes.
- [ ] 👤 #13440 feat(telemetry): add OSS metric, HTTP, and queue job observer seams — risk high · priority medium · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Adds zero-dependency MIT OSS telemetry, HTTP, and queue job observer seams so an in-process APM consumer can receive built-in om. metrics, HTTP completions, and queue job completions even when TELEMETRYBACKEND=off, while keeping dual OTLP…
  - First step: Runner: local mode
- [ ] 👤 #13456 feat(customers): show last contacted date on people, companies and deals (7700) — risk high · priority medium · 🗄 migration · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: People, companies and deals show a Last contacted date: the latest completed call, email or meeting that the viewer is allowed to see. It appears in the detail headers and highlights, and as an optional column on the three lists.
  - First step: Unit (jest):
- [ ] 👤 #14007 fix(shared): include tenant-wide rows in tenant scope filters (6029) — risk high · priority medium · issues #6029 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14007#issuecomment-7956164653)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Supersedes 10161
- [ ] 👤 #14139 feat(customers): add line items and a calculated value to deals (7700) — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/14139#issuecomment-7988979541)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: A deal can be described with product or service lines, and its value can be calculated from them instead of typed in. The deal always shows which of the two applies. Existing deals keep their value and stay manual.
- [ ] 👤 #14140 refactor(workflows): remove StepInstance.executionTimeMs usage ahead of 0.13.0 drop — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/14140#issuecomment-7986332918) (1×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Removes all application reads, writes, API/OpenAPI, validator, UI, fixture, and GDPR data-exit usages of the deprecated StepInstance.executionTimeMs (stepinstances.executiontimems) in `@open-mercato/core` (workflows), preparing 0.12.0 for…
  - First step: P0 — Workflow run step inspector duration (RunStepInspector): Open a completed workflow instance in the backoffice (/backend/workflows/instances/ ), click a completed step node on the canvas, and confirm the Step Inspector displays the ste…
- [ ] 👤 #14151 feat(promotions): make benefit labels and generated codes discoverable — risk high · priority medium · issues #7704, #7712 · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Supersedes 9656
- [ ] 👤 #13589 fix(onboarding): queue public signup emails to close timing oracle (5693) — risk high · priority low · issues #5693 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Moves all outbound emails triggered by POST /api/onboarding/onboarding off the synchronous request path onto a module-owned `@open-mercato/queue` queue (onboarding-signup-email) and equalizes password hashing on the existing-account branch…
  - First step: Failing-before proof: ran onboarding-start-account-privacy.test.ts against unpatched api/post/onboarding.ts (12 failed, 6 passed).
- [ ] 👤 #13659 refactor(shared): promote IP rate-limit preamble into enforceIpRateLimit (4184) — risk high · priority low · issues #4184 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Promotes the duplicated IP rate-limit preamble into a cross-cutting shared helper in `@open-mercato/shared`/lib/ratelimit/helpers (re-exported from `@open-mercato/shared`/lib/ratelimit) without importing `@open-mercato/core`/bootstrap from…
  - First step: yarn workspace `@open-mercato/shared` test src/lib/ratelimit/tests/enforceIpRateLimit.test.ts src/lib/ratelimit/tests/helpers.test.ts src/lib/ratelimit/tests/config.test.ts src/lib/ratelimit/tests/provider.test.ts — 4/4 suites, 78/78 tests…
- [ ] #14529 fix(auth, customeraccounts): equalize failed sign-in DB work across unknown and existing accounts (13969) — risk high · priority low · issues #13969 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Equalizes database query and write counts across failed sign-in paths in staff login, staff demo autologin, and customer portal login so unknown-account attempts perform the same DB work as existing-account failures and return byte-identic…
  - First step: Unit tests (`@open-mercato/core`: 13 suites / 195 passed; `@open-mercato/enterprise`: 2 suites / 69 passed) verifying uniform query/write counts, sentinel targeting, 401 parity, tenantless staff login, inactive/locked/unverified/valid-logi…
- [ ] 👤 #13359 feat(promotions): show usage and clarify list saves (12689) — risk medium · priority medium · issues #12689 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13359#issuecomment-7874567518)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Show current promotion usage and counts for linked rules, benefits and codes on list cards. The details page shows current uses for each linked static code and generated pool when the viewer has code-management access. Keep a keyboard and…

**sso**

- [ ] 👤 #12854 fix(security): consolidate proxy framing and SSO transaction locks — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/12854#issuecomment-7789125899)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Tracking plan: .ai/runs/2026-12-16-maintenance-entrypoint-security-basket.md Status: in-progress Consolidates 12824 and 12838. Both existing proxies pass the double-opt-in, exact-origin guided-tour allowlist into their nonce CSP. SSO confi…
- [ ] 👤 #14300 fix(sso): encrypt OIDC client secrets at rest (13932) — risk high · priority medium · 🗄 migration · issues #13932 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: SSO admins store an OIDC client secret that the API never returns, but the database kept that value in plaintext. The SSO module called tenant encryption on save, and without an encryption map that call left the secret unchanged. After thi…
  - First step: yarn workspace `@open-mercato/enterprise` test -- src/modules/sso — 50 suites, 620 passed

**communication_channels**

- [ ] 👤 #12982 fix(customers): bundle 6 CRM authorization, calendar, composer, and conflict-label fixes — risk high · priority high · issues #11000, #11463, #11498, #11596, #11805 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12982#issuecomment-7834429221)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Consolidates 6 open backport release/v0.11.x CRM & Customers bug, security, and test-regression PRs onto current main, resolving every prior review blocker/finding and every defect discovered across 3 rounds of code review (om-auto-review-…
- [ ] 👤 #13006 fix(communicationchannels): record the delivery on a provider copy stored before the success write — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/13006#issuecomment-7814471517)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Supersedes 11228
- [ ] 👤 #14126 fix(communicationchannels): make HTML-to-text conversion linear-time and tighten outbound HTML caps — risk high · priority medium · issues #13931 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes the quadratic-time HTML-to-text conversion DoS in packages/core/src/modules/communicationchannels/lib/email-mime.ts and tightens outbound HTML body size caps across the outbound compose routes and DI facade.
  - First step: yarn --cwd packages/core typecheck — passed
- [ ] 👤 #14409 fix(messages): hide BCC recipients from non-senders, forwards, and broadcasts (13961) — risk high · priority low · issues #13961 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14409#issuecomment-8097702564)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes BCC recipient disclosure across message detail responses, list counts, forward previews/forwards, reply-all, SSE broadcasts (including notifications and external delivery settlement), audit-log snapshots, and channel payload/metadata…

**sync-akeneo**

- [ ] 👤 #13026 fix(sync-akeneo): reconcile historical attachment sizes (7567) — risk high · priority high · issues #7567 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13026#issuecomment-7820979281)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Historical Akeneo imports can carry a recorded size that differs from the stored file, which makes the tenant's attachment quota inaccurate. The upgrade note provides an operator script that previews the discrepancy and, with explicit appl…

**customers**

- [ ] 👤 #13052 fix(customers): enforce legacy activity write permissions — risk high · priority high · issues #9158 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes 9158
  - First step: The source head passed hosted CI. The port carries forward TC-CRM-025, TC-CRM-7531, and six focused Jest suites. On the source, TC-CRM-025 measured 86 SQL statements for POST, 96 for PUT, and 72 for DELETE. Source CI · Source request-cost…
- [ ] 👤 #14088 fix(customers): scope CRM email browser refresh events (13181) — risk high · priority high · issues #13181 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14088#issuecomment-7975982525)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Recipient scoping & fail-closed guards: Private, unshared CRM email link refreshes (customers.email.linked) are scoped via recipientUserId to the mailbox owner only. Shared emails, shared team mailboxes, shared conversations, and visibilit…
- [ ] 👤 #12790 feat(sales): preselect the customer's catalog price on new order and quote lines (12375) — risk high · priority medium · issues #12375 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12790#issuecomment-7799560121)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Carries forward `@davidcelekli`'s implementation from 12722 (preserving original commit ancestry 8f82cca8d1 and 0f0c0d561a) and brings it to merge-ready state with review hardening, two live-QA UI fixes, user-guide documentation updates, a…
- [ ] 👤 #12890 fix(customers): resolve createdByName server-side on CRM detail routes (12877) — risk high · priority medium · issues #12877 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12890#issuecomment-7786318297)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Restricted CRM roles without auth.users.list (such as customers. managers or customers.people.view viewers) previously triggered background 403 errors from GET /api/auth/users?ids=... and saw "Unknown creator" on all 5 CRM detail pages (pe…
- [ ] 👤 #13288 fix(customers): apply deals list before interceptors to pipeline aggregate totals (10531) — risk high · priority medium · issues #10531 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13288#issuecomment-7872079763)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: On /backend/customers/deals/pipeline, lane card requests go through GET /api/customers/deals (makeCrudRoute, running route-scope before interceptors) with pipelineStageId, whereas lane counts, lane value sums, and the board total come from…
- [ ] 👤 #13537 fix(customers): respect viewer permissions on legacy person and company details — risk high · priority medium · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Refs 12690. The legacy person and company pages offered edits that their APIs would reject. A viewer could also land on a Notes tab without permission to load it. This change covers both reported CRM routes. The broader rollout to unrelate…
  - First step: Local Jest passed 125 customer tests and 42 shared UI tests. Core and UI package type checks passed. Scoped ESLint reported four warnings and no errors.
- [ ] 👤 #13584 fix(customers): edit, complete and filter native CRM tasks from the task list — risk high · priority medium · issues #10530 · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Supersedes 10546
- [ ] 👤 #13632 fix(queryindex,search): keep soft-deleted customer profiles out of search (8638) — risk high · priority medium · issues #8638 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Carries forward 9677 (https://github.com/open-mercato/open-mercato/pull/9677) with full commit ancestry and contributor authorship preserved, merges the latest main, and addresses the remaining review finding from https://github.com/open-m…
  - First step: yarn build:packages + yarn generate + yarn workspace `@open-mercato/core` build: PASS
- [ ] 👤 #14079 feat(ui,customers): enforce consistent DetailReadOnly pattern across detail components and CRM v2/deal pages — risk high · priority medium · issues #12690 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14079#issuecomment-7977373566)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Implements the shared DetailReadOnly read-only pattern across all interactive packages/ui/src/backend/detail/ primitives and completes the rollout to the remaining CRM v2 and deal detail pages so users without .manage (or denied by record-…
- [ ] 👤 #8669 fix(customers): contain activity calendars on phones — risk medium · priority medium · issues #8603 · [QA steps](https://github.com/open-mercato/open-mercato/pull/8669#issuecomment-7446193540)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: At 390×844, five fixed-width dates widened the company/person activity calendar. Bound the card and date-row flex children with min-w-0, use the shared horizontal ScrollArea, and keep all four navigation controls outside it. Focused dates…
- [ ] #12904 fix(customers): keep calendar validation inside the dialog body — risk medium · priority medium · issues #12418 · steps: none written, see what changed
  - Why: labelled qa-batch-check
  - What changed: Closes 12418.
- [ ] #13298 fix(customers): fix calendar week-view clipping, overflow names, narrow labels, focus ring, and Polish plurals (8878) — risk medium · priority medium · issues #8878 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13298#issuecomment-7869532496)
  - Why: labelled qa-batch-check
  - What changed: Item Status Fix ------------------- F3 — 30-min compact blocks clip the 2nd title line Fixed EventBlock.tsx: only apply line-clamp-2 on compact slots when height = 72 (COMPACTWRAPTITLEMINHEIGHTPX), leaving 30-min (58px) compact slots with…
- [ ] #13509 fix(customers): prevent stale schedule edits while activity history refreshes (11271) — risk medium · priority medium · issues #11271 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Fixes 11271. Saving an edit closed the dialog one frame before requesting fresh history. Until the GET finished, clicking the retained row or pressing Enter opened the original 08:00 schedule after saving 15:00.
  - First step: With a deferred history request, click and Enter both delivered 08:00 on unpatched main. The regression now blocks both and opens 15:00 after release.
- [ ] #13839 fix(customers): open the parent picker from an empty company hierarchy — risk medium · priority medium · issues #13834 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13839#issuecomment-7946451694)
  - Why: labelled qa-batch-check
  - What changed: A company with no links used to show only a message in Hierarchy. Editors can now open the existing Parent company picker from the empty state. The hint explains how to add a child from that company’s profile.
- [ ] 👤 #13840 fix(customers): separate agenda browsing from the activity date on save — risk medium · priority medium · issues #13835 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13840#issuecomment-7946441327)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Clicking a day inside Add activity looked like setting a meeting date, but Save still logged it at Now. On people, companies and deals, the week now appears in its own Agenda. Browsing leaves the draft intact. The user chooses when to brin…
- [ ] #13845 fix(customers): localize CRM linking dialog counters, settings, and company noun (8113) — risk medium · priority medium · issues #8113 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13845#issuecomment-7947874175)
  - Why: labelled qa-batch-check
  - What changed: Fixes the remaining CRM linking dialog localization, noun, and grammar defects reported in 8113 (footer edge inset from 7495 was already fixed on main by 8534; mobile bottom-sheet width was fixed by 13756 — both are preserved untouched):
- [ ] #13849 fix(customers): restore keyboard focus when closing the activity picker from Agenda — risk medium · priority medium · issues #13848 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Restore keyboard focus to Date and time when a user closes the picker opened from Agenda. Follow-up to 13840.
  - First step: Reproduced in Chrome on the previous production UI. Escape, Cancel and Apply all lost focus to the document body. The ordinary date picker returned focus to its button.
- [ ] #14045 fix(customers): contain activity types table overflow inside its card — risk medium · priority medium · issues #7169 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Closes 7169
  - First step: Unit test (packages/core/src/modules/customers/components/tests/ActivityTypeEditor.test.tsx): asserts the embedded DataTable sits inside a focusable role="region" named "Activity types" with w-full min-w-0 max-w-full overflow-x-auto and ta…
- [ ] #14047 fix(customers): wire aria-required, aria-invalid, and error links in DealCustomFieldControl — risk medium · priority medium · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: packages/core/src/modules/customers/components/detail/create/dealCustomFieldControl.tsx Generate deterministic per-instance IDs via React.useId() (fieldId, labelId, descriptionId, errorId) instead of cloning id onto direct root elements in…
  - First step: Unit tests (Jest, targeted):
- [ ] #14502 fix(customers): wrap long unbroken display names in RolesSection title (10269) — risk medium · priority medium · issues #10269 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14502#issuecomment-8111432256)
  - Why: labelled qa-batch-check
  - What changed: When a person or company display name contains a long unbroken token without spaces (for example QA- followed by 70 A characters), the inner heading inside RolesSection (My roles with {{name}} / Roles at {{name}}) previously had no min-w-0…
  - First step: P1 — Unbroken display name on Person v2 & Company v2 (narrow mobile widths):
- [ ] #13756 fix(customers): keep LinkEntityDialog full-width on mobile viewports (9230) — risk low · priority medium · issues #9230 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13756#issuecomment-7932563823)
  - Why: labelled qa-batch-check
  - What changed: On a 375×667 phone viewport, the Link existing deal dialog (and every other CRM LinkEntityDialog caller — deals, people, companies) opened as a 343 px bottom sheet pinned to the left edge with a 32 px gap on the right.

**checkout**

- [ ] 👤 #13058 fix(checkout): render payer email variables as plain text — risk high · priority high · issues #9159 · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes 9159 Supersedes 9618 Source doc: .ai/specs/implemented/2026-03-19-checkout-pay-links.md
- [ ] 👤 #13752 fix(money): resolve precision follow-ups from 7324 (9429) — risk high · priority high · issues #9429 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13752#issuecomment-7939304703)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Closes 9429
- [ ] #14032 fix(api): bound public request bodies (13173) — risk high · priority high · issues #13173 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14032#issuecomment-7981511424)
  - Why: labelled qa-batch-check
  - What changed: Carries forward 13445 with full commit ancestry preserved, merged cleanly with current main, and addresses all review findings from review 6432510005:
- [ ] 👤 #12586 feat(checkout): add the checkout session aggregate (B.1) — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/12586#issuecomment-7711738087)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Adds the checkout session aggregate of spec Phase B.1, the storage and commands the session-based checkout builds on: tables checkoutsessions and checkoutsessionevents, with one live session per cart enforced by a partial unique index (als…
- [ ] 👤 #13102 feat(checkout): add checkout session routes with buyer binding, step navigation, rate limits and session expiry (B.1) — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/13102#issuecomment-7842952107)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Buyers create, read, patch, navigate and cancel a checkout session over HTTP. Staff list and read sessions. Abandoned sessions expire, and existing organizations get the expiry schedule through an upgrade action.
- [ ] 👤 #13341 feat(checkout): quote delivery rates with a store flat-rate fallback (B.3) — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/13341#issuecomment-7914584868)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: New buyer route GET /api/checkout/sessions/current/delivery-options (token in X-Checkout-Session-Token only). It answers 200 { options: [{ deliveryMethodCode, providerKey, serviceCode, label, cost, currencyCode, estimatedDays, source }], e…
- [ ] #12994 fix(checkout): localize customer details on public payment links — risk medium · priority medium · issues #9873 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Closes 9873.
  - First step: Cycle 1 found a missing required field in the test fixture. Cycle 2 exercised the corrected fixture on e62eaaaf03ba9e5399c5ecac50ef2da8c531ce0c. The original Jest regressions, the focused local Playwright case, and the GitHub checkout inte…
- [ ] #13755 fix(checkout): localize Donation campaign and Event ticket field sets (9266) — risk low · priority low · issues #9266 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13755#issuecomment-7935234355)
  - Why: labelled qa-batch-check
  - What changed: On /backend/checkout/pay-links/create (and the template forms), the Donation campaign and Event ticket field sets stayed in English on the Polish UI (and other non-English locales), even though Service package (Pakiet usług) was already tr…

**planner**

- [ ] 👤 #13240 fix(planner): bound date-specific availability replacements (13227) — risk high · priority high · issues #13227 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: POST /api/planner/availability-date-specific and the planner.availability.date-specific.replace command now enforce input and transaction fan-out bounds at both the Zod schema/route boundary (plannerAvailabilityDateSpecificReplaceSchema) a…
  - First step: Local runner: 7 planner Jest suites passed (44/44 tests), node scripts/check-upgrade-notes-fragments.mjs, yarn i18n:check-sync, yarn i18n:check-values --baseline, yarn i18n:check-usage, yarn generate, `@open-mercato/core` build + typecheck…

**search**

- [ ] 👤 #13280 fix(search): exclude encrypted fields from full-text indexes by default (10175) — risk high · priority high · issues #10175 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13280#issuecomment-7869523589)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Keep encrypted customer details out of new full-text documents by default while preserving authorized name lookup through token search.
- [ ] 👤 #13304 fix(search): hoist strategy availability cache to process scope (2981) — risk high · priority high · issues #2981 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13304#issuecomment-7870211684)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: PR 3058 memoized the vector drivers, indexing queues, and legacy fulltext driver on globalThis (with SEARCHDISABLESINGLETONCACHE=1), leaving SearchService's availabilityCache and availabilityInflight as per-instance Maps. Because SearchSer…
- [ ] #14150 fix(search): keep topbar search type labels readable with long subtitles (14145) — risk low · priority medium · issues #14145 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Backoffice users searching from the topbar (TopbarSearchInline) previously saw the derived entity-type label (such as Service or Usługa) collapse to a single letter (S… / U…) whenever a search result carried a long subtitle.
  - First step: yarn workspace `@open-mercato/shared` build, yarn workspace `@open-mercato/ui` build, yarn workspace `@open-mercato/search` build — passed.

**sync_excel**

- [ ] 👤 #13287 fix(syncexcel,wms): resolve CSV headers by column position (11108) — risk high · priority high · issues #11108 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Both Sync Excel (customers.person CSV import) and WMS inventory CSV import previously keyed mapped columns by header text, causing duplicate headers (exact duplicates, trimmed collisions, and blank headers whose generated Column N label ma…
  - First step: Unit tests (14 suites, 147/147 passed on 7888e101bc):

**channel_gmail**

- [ ] 👤 #13293 fix(channelgmail): bound inbound sync memory (13189) — risk high · priority high · issues #13189 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Bound Gmail RAW response reads and MIME decoding, and apply a shared byte budget to inbound batches. Resume partial Gmail history, INBOX fallback, selected-label fallback and import pages by message ID. Keep import queries and message coun…
  - First step: Local runner. Five targeted Gmail suites passed, with 134 tests covering the mocked Gmail client and adapter.
- [ ] 👤 #13390 fix(communicationchannels,channelgmail): prevent duplicate sends, read-back splits, and sent-copy duplicates (9077) — risk high · priority high · issues #9077 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13390#issuecomment-7875254811)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes 9077

**business_rules**

- [ ] 👤 #13381 fix(businessrules): register API route manifests in standalone workers (7361) — risk high · priority high · issues #7361 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13381#issuecomment-7890234775)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: packages/shared/src/lib/bootstrap/types.ts & factory.ts — Add optional additive apiRoutes?: ApiRouteManifestEntry[] to BootstrapData; register it via registerApiRouteManifests(data.apiRoutes) when no manifest is registered yet (getApiRoute…
- [ ] 👤 #13299 fix(businessrules): guard and record rule changes for undo (11202) — risk high · priority medium · issues #11202 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Administrators can undo business rule changes from the last-operation bar. Extensions can veto changes and subscribe to committed changes to rules, sets and memberships.
  - First step: Local runner. Package builds, generation, three i18n checks, typecheck, core and app typechecks, focused ESLint and the production app build passed. The build used the CI split with a separate app typecheck.
- [ ] 👤 #12575 feat(businessrules): condition builder with an editable JSON mode and a plain-language summary — risk medium · priority low · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: The shared ConditionBuilder (business rules, and workflow node / edge / branching-route conditions) gets a clearer rule editor:
  - First step: components/utils/tests/conditionSummary.test.ts: summary for flat, nested, negated, field-comparison and unfinished trees.

**docker-compose.yml**

- [ ] 👤 #13448 fix(ai-assistant): secure hybrid MCP key provisioning and reuse (13444) — risk high · priority high · issues #13444 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13448#issuecomment-7887250902)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Closes 13444

**query_index**

- [ ] 👤 #13474 fix(queryindex): reauthorize guard-transformed purge targets — risk high · priority high · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: A query-index purge guard can rewrite the entity type, but the route currently refuses every target change. Reauthorize the validated transformed target through the complete registered and legacy guard pipeline before queueing it. Only the…
  - First step: Two focused core suites: 31 tests passed (2026-12-20).
- [ ] 👤 #13663 fix(db): repair read-replica routing for CRUD, search, and RLS recovery — risk high · priority high · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Live QA of PR 11935 against PostgreSQL 17 streaming replicas (primary + shared standby + per-module catalog standby) and Enterprise RLS uncovered three defects that broke read-replica routing and recovery:
  - First step: Local gate (local mode, no compose app container):
- [ ] 👤 #13368 fix(query): optimize phase-1 encrypted sort with lean decrypt and top-k selection (11486) — risk high · priority medium · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Sorting lists by an encrypted column (People by name/primaryEmail, Companies by displayname, Deals by title) decrypted every candidate row through a full async decryptEntityPayload call, sorted all of them in memory, and blocked the event…
  - First step: Passed: yarn build:packages, yarn generate (on 1f6ae021b20), shared and core typecheck, ESLint on the changed files, template sync.
- [ ] 👤 #13467 fix(queryindex): honor entity blocklist in status, warmup, and subscribers and add search-tokens:purge CLI (13462) — risk high · priority medium · issues #13462 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes three gaps in OMQUERYINDEXENTITYBLOCKLIST handling (extending .ai/specs/2026-12-14-query-index-entity-exclusions.md) and adds the batched search-tokens:purge operational CLI command:
  - First step: Ran yarn build:packages and yarn generate — passed.
- [ ] 👤 #14333 fix(search): skip raw UUID values and technical dedup keys in searchtokens (14331) — risk high · priority medium · issues #14331 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14333#issuecomment-8053672787)
  - Why: merged with needs-human-qa; qa-approved has no qualifying human grant
  - What changed: Eliminates searchtokens bloat from raw UUID values in non-id columns (such as performedby, assignedby, assignedto) and technical deduplication keys (idempotencykey, putawaykey, sourcekey, appliedreceiveidempotencykeys) while preserving exa…

**documents**

- [ ] 👤 #13539 fix(documents): preserve edits across restores and correct sharing selections (13536) — risk high · priority high · issues #13536 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13539#issuecomment-7904521466)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: A disconnected editor could bring discarded text back after a restore. The collaboration service now checks the version of the client's document before syncing. Archive and export wait for the active editor to finish saving. Save conflicts…
- [ ] #13186 fix(documents): prevent exponential backtracking in PDF table header promotion — risk medium · priority high · steps: none written, see what changed
  - Why: labelled qa-batch-check
  - What changed: sanitizePdfExportContent promotes a leading all- table row to with LEADINGTABLEHEADERROWPATTERN. Inside its repeated group the cell body [\s\S]? could also consume , so a first row of many cells followed by a made the engine try every spli…
- [ ] #13754 fix(documents): stop detail header title from overlapping back link (9264) — risk medium · priority medium · issues #9264 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13754#issuecomment-7931511757)
  - Why: labelled qa-batch-check
  - What changed: Minimal, DS-compliant fix strictly scoped to packages/documents/src/modules/documents/backend/documents/[id]/DocumentPageClient.tsx (without touching Page.tsx or design-system governance files):

**tooling / docs**

- [ ] #13567 fix(ci): restore automatic backports for merged fork contributions — risk high · priority high · steps: none written, see what changed
  - Why: labelled qa-batch-check
  - What changed: Tracking plan: .ai/runs/2026-12-21-10091-fork-backport-automation.md Status: complete (automation repair prepared; release delivery pending deployment)
- [ ] 👤 #14572 ci(release): publish to npm via trusted publishing only — risk high · priority high · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: No workflow uses an npm token any more. Stable releases and main snapshots already published through npm Trusted Publishing (12399); npm-snapshot-preview.yml was the last one on a token. It now authenticates with GitHub OIDC only, with no…
  - First step: node --test scripts/tests/preview-workflows.test.mjs scripts/tests/release-workflow.test.mjs scripts/tests/npm-provenance-runners.test.mjs: 37 passed
- [ ] 👤 #14599 ci: scope workflow secrets to environments and tokens to jobs — risk high · priority high · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Workflows now read secrets only through GitHub environments and get write tokens only on the jobs that need them. Together with the settings below, a workflow changed on a branch cannot reach a deployment or release secret before a code ow…
  - First step: actionlint on the changed workflows: it reports only the custom Blacksmith runner labels and three expression warnings in ci.yml, on lines this PR does not change.
- [ ] 👤 #14611 fix(ci): keep preview credentials out of public workflow runs — risk high · priority high · issues #14001 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Preview: the password, share link, share token, hostname and sandbox ID are masked as soon as they exist. The link and login are written only to /workspace/.preview-access (mode 600) in the sandbox. The run shows the sandbox name and links…
  - First step: node --test on the new guard and the seven existing test files for these workflows: 65 passed.
- [ ] 👤 #14761 ci: load workflow credentials from 1Password and remove Dokploy — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/14761#issuecomment-8201797027)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Workflows load their credentials from 1Password instead of GitHub secrets. The only secret left in GitHub is OPSERVICEACCOUNTTOKEN: a service account token that can read one vault, stored only in the environments that need that vault. Same…
- [ ] 👤 #7050 docs(github): add Marynat, tvylormvde, KamilNahotko to The Good Code certified partners — risk high · priority low · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Adds Marynat, tvylormvde and KamilNahotko to The Good Code contributor list in .github/certified-partners.yml, so these accounts can use /label on pull requests (see .github/workflows/community-labels.yml).
- [ ] #13559 test(customeraccounts): cover portal role saves and catalog failures — risk low · priority medium · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Select the header Save button in the portal role integration test introduced by 12964. The editor renders a Save button in both the header and footer. Cover rejected portal feature catalog requests with a real telemetry reporter and assert…
  - First step: Both cases in TC-CACC-PORTAL-FEATURES-001 passed against the isolated production build.

**storage_s3**

- [ ] 👤 #13578 fix(storage-s3): scope tenant quota scan with S3 prefixes (2387) — risk high · priority high · issues #2387 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Replaces the unbounded driver.listObjects('', 1000, continuationToken) full-bucket scan in readTenantStorageUsageBytes() (POST /api/storage-providers/s3/upload fallback path when attachmentQuotaService is not registered) with trailing-slas…
  - First step: Ran new upload.test.ts cases before production edits and confirmed all 6 failed for the expected reasons ("" prefix, uncapped quota, unblocked keyOverride bypasses).

**docker-compose.fullapp.yml**

- [ ] 👤 #13641 fix(docker): suppress examples and demo users in production init (10344) — risk high · priority high · issues #10344 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Pass --no-examples --no-demo-users at all shipped production container, Railway, and standalone-template initialization callers so a fresh production boot creates only the requested bootstrap operator and required module defaults — no modu…
  - First step: node --test scripts/tests/prod-init-no-examples.test.mjs scripts/tests/root-compose-backcompat.test.mjs scripts/tests/init-or-migrate.test.mjs scripts/tests/fullapp-compose-auth-defaults.test.mjs scripts/tests/fullapp-compose-init-account-…
- [ ] 👤 #11298 fix(docker): pass FORMSENCRYPTIONMASTERKEY through fullapp compose — risk high · priority medium · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: On production deployments that use docker-compose.fullapp.yml (such as the Dokploy portal), the forms module fails with:
  - First step: node --test scripts/tests/root-compose-backcompat.test.mjs scripts/tests/fullapp-compose-app-allowed-origins.test.mjs: 36 pass, 0 fail.
- [ ] 👤 #13466 fix(search): stop no-op fulltext queue churn, isolate single-record indexing, and align Compose defaults (13461) — risk high · priority medium · issues #13461 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Platform operators and Docker Compose deployments hit three runtime/configuration defects:
  - First step: yarn workspace `@open-mercato/search` test — 100 passed, 8 PG-only skipped (1,222 passed tests), including new fulltext-upsert.test.ts and fulltext-index-worker-isolation.test.ts.

**entities**

- [ ] 👤 #13662 feat(entities): add check-kms-readiness CLI command (11658) — risk high · priority high · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Implements Phase 1 of .ai/specs/2026-12-05-check-kms-readiness-command.md for Refs 11658 (Phase 2 S3 agent-artifact inspection remains open for a follow-up PR, so 11658 stays open).
  - First step: yarn workspace `@open-mercato/shared` build && yarn workspace `@open-mercato/shared` typecheck — passed

**forms**

- [ ] #13758 fix(forms): route portal PDF download through participant endpoint and localize errors (7564) — risk high · priority high · issues #7564 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13758#issuecomment-7931463092)
  - Why: labelled qa-batch-check
  - What changed: On the customer portal form completion screen (/ /portal/forms/ ), clicking Download PDF copy called the staff-only endpoint GET /api/forms/submissions/:id/pdf instead of the participant-scoped endpoint GET /api/forms/public/submissions/:i…
- [ ] 👤 #14063 fix(forms): reject patternProperties and disallow unsafe JSON Schema keywords (13930) — risk high · priority medium · issues #13930 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Forms allowed arbitrary JSON Schema keywords such as patternProperties in form version schemas (validators.ts accepted open records, FormVersionCompiler only checked top-level pattern, and stripOmKeywordsForAjv only stripped x-om- and patt…
  - First step: yarn workspace `@open-mercato/core` test src/modules/forms/tests --testPathIgnorePatterns='\.pg\.test\.ts$' --no-coverage — 108/108 suites passed (1207/1207 tests)
- [ ] #13022 fix(forms): honor personal invitation locale and return 404 for malformed resume-token IDs — risk medium · priority medium · issues #11528, #12044 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13022#issuecomment-7814444786)
  - Why: labelled qa-batch-check
  - What changed: Bundles two open Forms bug-fix PRs targeting main (no backport label):

**backups**

- [ ] 👤 #13763 fix(backups): exclude superusers from rotation writer fence (13675) — risk high · priority high · issues #13675 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13763#issuecomment-7936601876)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Exclude superuser login roles (AND NOT l.rolsuper) from the writer-privilege membership subquery in assertFence() (packages/enterprise/src/modules/backups/lib/rotation-verification/postgres-dataset.ts:336), matching the sibling DDL fence q…

**eudr**

- [ ] #13790 fix(eudr): preserve filed evidence and align submission checks and reports (13789) — risk high · priority high · 🗄 migration · issues #13789 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13790#issuecomment-7942614561)
  - Why: labelled qa-batch-check
  - What changed: A routine edit could make stale evidence appear current, and exporting an archived statement could return different supporting records each time. Submission now checks the same evidence and risk decision as readiness and the export. A fili…
- [ ] 👤 #14597 fix(auth): deny out-of-scope home organization fallback across inline routes (13898) — risk high · priority medium · issues #13898 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14597#issuecomment-8126875027)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: When a user whose home organization is A holds a role restricted to organization B and sends a request with no organization selected, inline organization-scope fallbacks (scope?.selectedId ?? auth.orgId ?? null and unguarded filterIds ===…
- [ ] 👤 #13302 fix(eudr): run large plot GeoJSON imports as a background job (11212) — risk high · priority low · issues #11212 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Runs large EUDR plot GeoJSON imports (and explicit async: true imports from the UI) as a background queue job with a durable ProgressJob, following the catalog bulk-create pattern while keeping small synchronous requests backward compatibl…
  - First step: packages/core/src/modules/eudr/lib/tests/plotImport.test.ts (checkpoint parsing, enqueue success/failure/timeout fencing/already-running race/failJob failure, worker progress + per-item failures + trusted system context + terminal guard +…
- [ ] #14168 fix(eudr): protect draft edits and streamline evidence, risk and reporting workflows (14167) — risk medium · priority high · issues #14167 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14168#issuecomment-8002000121)
  - Why: QA approval is stale or its tested head is unverified
  - What changed: EUDR operators can lose an upstream reference when saving a draft or abandon unsaved evidence when creating a plot. The statement lifecycle controls can also act on saved values while the form shows newer edits.

**Dockerfile**

- [ ] 👤 #13838 feat(core,ci,ledger): bundle partner-request group 3 PRs (13790, 13163, 12990, 12986, 12985, 12970, 12808, 12806) — risk high · priority high · 🗄 migration · issues #6381, #13789 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Bundled partner-request Group 3 PR combining 8 open PRs targeting main, resolved cleanly against origin/main (7dc2174e44). (Replaces 13837 without 12990's 3,000-file upstream merge commit 6066076ab0 that tripped the GitHub commit file cap…
  - First step: Local dependency-free checks: workflow & action YAML parsing OK; ci-merge-coverage.test.mjs, yarn-install-crash-retry.test.mjs, workflow-action-pins.test.mjs, and gdpr-subprocessors.test.mjs all pass.
- [ ] 👤 #14706 fix(docker): run production compose app and mcp services as non-root omuser — risk high · priority high · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: The production open-mercato/app runner image already defaults to non-root USER omuser (1001) in Dockerfile:670 and packages/create-app/template/Dockerfile:198, but the production Docker Compose stacks (starters/docker/compose.fullapp.yml,…
  - First step: node --test across 18 Compose/Docker/backcompat/security/gitattributes/init suites (scripts/tests/docker-production-runtime.test.mjs, dockerfile-runtime-copy.test.mjs, root-compose-backcompat.test.mjs, fullapp-dev-agent-security.test.mjs,…
- [ ] 👤 #12563 feat(search): add app-owned full-text providers and Enterprise adapters — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12563#issuecomment-7767022908) (1×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Separate stock Meilisearch driver package & app-owned provider model: Extracted stock Meilisearch (open-mercato/meilisearch, legacy alias meilisearch) into the independent MIT package `@open-mercato/fulltext-meilisearch` (zero runtime depe…
  - First step: P0: In an approved Azure sandbox using a unique disposable shared-index prefix and auto-create enabled, start with the index absent. Resolve the provider and index a synthetic first record through Mercato. Verify index creation, ready diag…
- [ ] 👤 #12568 feat(events): add PostgreSQL default and Core NATS cross-process event transport packages — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12568#issuecomment-7708296941)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Extracts the default PostgreSQL LISTEN/NOTIFY cross-process event bridge into a standalone public npm package (`@open-mercato/event-transport-provider-postgres`, enabled by default in both apps/mercato and packages/create-app/template), an…
- [ ] 👤 #12571 feat(search): add app-owned npm vector store providers with pgvector and Qdrant packages — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12571#issuecomment-7713902553)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Implements app-owned npm vector-store providers for Open Mercato (`@open-mercato/search`/vector/provider) so deployments can register and switch vector storage backends (open-mercato/pgvector by default, or open-mercato/qdrant) consistentl…
- [ ] 👤 #12624 feat: ElevenLabs voice agents integration (enterprise) — risk high · priority medium · 🗄 migration · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Implements the ElevenLabs voice agents integration from .ai/specs/enterprise/2026-12-10-elevenlabs-voice-agents-integration.md. The OSS prerequisites (Part B) were merged in 12292 and the spec in 12199. Supersedes 12623.
  - First step: tsc for packages/enterprise and packages/enterprise-elevenlabs: 0 errors.
- [ ] 👤 #12756 feat(ledger): consolidate financial modules into `@open-mercato/ledger` with prototypes and reporting — risk high · priority medium · 🗄 migration · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Consolidates six financial/ledger pull requests into a single merge-ready PR and extracts the entire financial accounting cluster (ledger, salesinvoicesglposting, journalentrylinedimensions) out of `@open-mercato/core` into its own standal…
  - First step: yarn build:packages && yarn generate && yarn build:packages — PASS (125/125 packages)
- [ ] 👤 #13611 feat(inboxops): ingest inbound email attachments and extract proposal details — risk high · priority medium · 🗄 migration · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Supersedes 9066
- [ ] 👤 #14029 feat(storefront): add the storefront app on the public storefront API — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/14029#issuecomment-7960941207)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Adds apps/storefront, the reference storefront from .ai/specs/2026-08-14-storefront-app.md. It is a Next.js app that reads only the public storefront, cart and customer account APIs and renders with `@open-mercato/storefront-ui` (merged in…
- [ ] 👤 #14127 chore(telemetry): remove deprecated legacy New Relic host-agent preload and root config — risk high · priority low · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Removes the deprecated legacy New Relic Node.js host-agent preload (applyLegacyNewRelicAgentPreload), root newrelic.js, bundled newrelic dependency, and remaining host-agent config/env references scheduled for removal in 0.12.0 (earliest-r…
  - First step: node scripts/check-deprecations.mts: passed (0 violations, 0 stale; --report=0.12.0 has 0 newrelic tags).
- [ ] 👤 #14128 refactor(scheduler): remove deprecated scheduler-trigger- packages and legacy provider aliases — risk high · priority low · [QA steps](https://github.com/open-mercato/open-mercato/pull/14128#issuecomment-7989326503)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Removes the deprecated `@open-mercato/scheduler-trigger-bullmq` and `@open-mercato/scheduler-trigger-postgres` compatibility forwarding packages and legacy OMSCHEDULERTRIGGERPROVIDER package-name aliases (earliest-removal=0.12.0, shipped d…

**channel_discord**

- [ ] 👤 #14065 fix(communicationchannels): reserve channel system address and isolate technical senders (13873) — risk high · priority high · issues #13873 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14065#issuecomment-7973483317)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Previously, resolveCommunicationChannelsSystemUserId queried users by emailhash and tenantid without checking users.kind, no per-tenant service user was created by default, and no auth/profile/SCIM/SSO endpoint rejected reserved internal a…
- [ ] 👤 #14422 fix(communications): preserve scheduled recipients, inbox progress and notification delivery (14418) — risk high · priority high · 🗄 migration · issues #14418 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14422#issuecomment-8100177254) (3×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: The editor and delivery worker now agree on the recipient after undo, saving a draft cancels its scheduled release, renewing a Gmail watch keeps pending inbox progress, and old push jobs leave replacement registrations active.
  - First step: P0 / administrator: On custom push, fail the selected recipient’s device lookup. Verify truthful localized error/Retry, then attempt the header button and Cmd/Ctrl+Enter: neither may send a POST. Repeat while loading, after changing recipi…

**example_customers_sync**

- [ ] 👤 #14073 fix(commands): add gated durable recovery with fenced retirement — risk high · priority high · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/14073#issuecomment-7995791464)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Supersedes 13284

**package.json**

- [ ] 👤 #14107 feat(security): enforce typed module API route authentication (1518) — risk high · priority high · issues #1518 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14107#issuecomment-7987902766)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Supersedes 13073

**assisted_selling**

- [ ] #14164 fix(directory): narrow selected-organization scope to feature-granted organizations (13872) — risk high · priority high · issues #13872 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14164#issuecomment-8012080093)
  - Why: labelled qa-batch-check
  - What changed: Fixes cross-organization privilege escalation when a user holds both a broad low-privilege role (e.g. employee) and an organization-scoped administrative role granting a feature only in organization B. Previously, selecting organization B…
- [ ] 👤 #14190 feat(assistedselling): buyer thread routes bound to the cart token — risk high · priority high · issues #9398 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14190#issuecomment-8008954254)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Four public storefront routes for the buyer, bound to the X-Cart-Token header and the store the Host resolves:
- [ ] 👤 #13130 feat(assistedselling): conversation data model and staff thread open/list — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/13130#issuecomment-7847770446)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: This is step AS2a of .ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md. Its prerequisites, AS1 10446 and CA10a 13017, are both merged.

**privacy**

- [ ] 👤 #14219 fix(privacy): replace colons in privacy BullMQ queue names (14213) — risk high · priority high · 🗄 migration · issues #14213 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Enterprise deployments running QUEUESTRATEGY=async (BullMQ) with OMENABLEENTERPRISEMODULES=true crash-loop yarn mercato queue worker --all on startup with Failed: Queue name cannot contain :, preventing all BullMQ workers in the applicatio…
  - First step: yarn workspace `@open-mercato/enterprise` build — passed (1,812 entry points).

**workflows**

- [ ] 👤 #14298 fix(workflows): refuse unattended CALLAPI author-role fallback (13891) — risk high · priority high · issues #13891 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Error-handler runs and event/schedule-started process runs previously left metadata.initiatedBy empty. CALLAPI and INVOKEAGENT then fell back to definition.createdBy, so an administrator-authored workflow could execute with administrator r…
  - First step: Related unit tests: unattended-initiator, resolve-call-api-role-ids, workflow-error-handler (43 passed); process-workflow-start + process-execution-starter-no-workflows (11 passed)
- [ ] 👤 #12993 feat(workflows): support absolute user-task deadlines from context (7181) — risk high · priority medium · issues #7181 · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Supersedes 7189 Fixes 7181
- [ ] 👤 #13633 feat(workflows): live step events, step sub-status and run-log messages — risk high · priority medium · 🗄 migration · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: The workflow run view now updates live, step by step: a step state-change event is broadcast to the browser, a running step can carry an optional sub-status (for example ringing / oncall), and the run log shows readable progress messages.…
  - First step: tsc on packages/core: clean.
- [ ] 👤 #14178 fix(workflows): guard CALLAPI endpoint interpolation against path traversal (13908) — risk high · priority medium · issues #13908 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14178#issuecomment-7996071329)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Workflow authors can interpolate context values into CALLAPI endpoint templates such as /api/catalog/products/{{context.productId}}. Previously, executeActivityByType pre-interpolated the config with raw unencoded strings, executeCallApi i…
- [ ] 👤 #12636 fix(workflows): keep trigger condition values typed in the visual editor (11107) — risk medium · priority high · issues #11107 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Editing a filter value in the Studio's Triggers dialog saved it as raw text, so lineCount 5 was stored as "5" and the trigger silently stopped matching. This PR saves the type the operator compares against, and stored values round-trip unc…
  - First step: All on the final SHA: typecheck clean (uncached); jest core 3521 suites / 39084 tests pass, shared 432 / 6001 pass; TC-WF-11107 passes.

**.devcontainer**

- [ ] 👤 #14316 feat(ai-assistant): remove OpenCode runtime and legacy Command Palette — risk high · priority high · 🗄 migration · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Implements .ai/specs/2026-12-24-remove-opencode-and-legacy-command-palette.md (Refs 14312): single-stage breaking removal of the OpenCode sidecar runtime and Legacy Command Palette (Cmd+J, POST /api/aiassistant/{chat,route}, `@open-mercato…
  - First step: All 9 ordered .ai/agentic.config.json validation gate commands (build:packages, generate, i18n:check-sync, i18n:check-values --baseline, i18n:check-usage, typecheck 137/137, test 136/136 after fixing apply-starter-preset.test.ts, build:app…

**configs**

- [ ] 👤 #12671 fix(agentorchestrator): make settings writes atomic and version-check undo (12667) — risk high · priority medium · issues #12667 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12671#issuecomment-7740712986)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Admins saving or undoing agentorchestrator tenant settings (trace capture policy and OTel export settings) previously faced three concurrency gaps: execute read the ModuleConfig row, checked the optimistic lock, and called moduleConfigServ…
- [ ] 👤 #14130 refactor(configs,ui,upgrade-actions): remove deprecated legacy upgrade-actions bridges — risk high · priority low · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Removes the legacy configs and ui upgrade-actions compatibility bridges that shipped deprecated in v0.11.0 (earliest-removal=0.12.0), decouples `@open-mercato/upgrade-actions` from those bridges, prunes the 9 stale allowlist entries from s…
  - First step: Runner: local mode (no Compose app container running)
- [ ] #13374 fix(configs): keep queue status labels unclipped, tables contained, and explain local n/a timings — risk medium · priority low · issues #9733 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Addresses the three remaining low UI polish defects reported in 7545's review (tracked in 9733) on QueueStatusPanel:
  - First step: jest --config packages/core/jest.config.cjs src/modules/configs/tests/ src/modules/configs/api/queues-status/tests/ — 7 suites, 77 tests passed (including 5 new QueueStatusPanel tests)

**notifications**

- [ ] 👤 #12672 feat(agentorchestrator): add trace review acknowledgement for needs-review and not-applicable queues — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/12672#issuecomment-7750305073)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Closes the operational review loop for Agent Orchestrator traces in the needs-review and not-applicable queues (introduced by 11558):
- [ ] 👤 #14225 fix(notifications): batch preference reads and exclude delivery events from triggers (14216) — risk high · priority medium · issues #14216 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Broadcast notification creation previously issued N × K sequential notificationpreferences queries inside resolveChannelsForRecipients (packages/core/src/modules/notifications/lib/notificationService.ts) and emitted notifications.created,…
  - First step: yarn generate & yarn workspace `@open-mercato/core` build: passed.
- [ ] 👤 #13325 fix(notifications): honor scoped notification service overrides (11209) — risk high · priority low · issues #11209 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes 11209. Notification producers now use the service registered in the current request scope. Previously an app could install an override and still have the built-in implementation deliver notifications.
  - First step: Local Jest runner passed 99 tests across seven notification and Promotions suites. The new integration suite covers the DI seam directly. There are no page or API changes.
- [ ] 👤 #14306 fix(notifications): stop notifying deactivated staff accounts (13980) — risk high · priority low · issues #13980 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14306#issuecomment-8097744298)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Deactivating a staff account (clearing Active, isConfirmed = false) ends sessions and blocks sign-in, but the notifications module only excluded deleted users. A former employee kept receiving in-app notifications, notification e-mails and…

**scripts**

- [ ] 👤 #12777 ci: block non-core-team additions to core modules in the enterprise guard — risk high · priority medium · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Contributors outside the core team can no longer add new files under packages/core/src/modules/. The check now fails and tells them to put new functionality in its own npm package under packages/. Edits to existing core files and new suppo…
  - First step: node --test scripts/tests/core-modules-contribution-guard.test.ts scripts/tests/enterprise-contribution-guard.test.ts: 33/33 pass (the existing enterprise tests are unchanged).

**cache**

- [ ] 👤 #12929 fix(cache): harden persistent record sealing (12846, 12847) — risk high · priority medium · issues #12846, #12847 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Persistent cache reads now report keyunavailable when no encryption key can be resolved. If initialization of the key service fails, reads and writes share the failed lookup for one second before retrying. Authentication failures still pro…
  - First step: Local runner. Both changed package type checks, the cache build and 18 targeted shared, cache and Core tests passed. The tests cover recovery after backoff, outage telemetry, salted writes, old reads and cache invalidation.

**guided_tours**

- [ ] #13046 fix(guided-tours): hide the account menu entry when tours are disabled — risk high · priority medium · issues #13041 · steps: none written, see what changed
  - Why: labelled qa-batch-check
  - What changed: Fixes 13041.

**portal**

- [ ] #13118 fix(portal): translate permissions and reject unknown organization login — risk high · priority medium · issues #13095, #13096 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Portal profiles now display existing translated permission names instead of raw feature IDs. Login pages for unknown organizations now show the existing not-found state immediately and omit sign-in/sign-up controls in the public header.
  - First step: Before implementation: both reported page regressions failed (2 failed, 11 passed).

**channel_ms365**

- [ ] 👤 #13190 fix(channelms365): bound the raw bytes one inbound sync call holds — risk high · priority medium · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes Striga finding c31d284e (MEDIUM, CWE-770/CWE-400): the Microsoft 365 adapter fetched and normalized every message of a delta or import page (up to 200, each up to the 50 MB MIME cap) into one array before returning, so a page of larg…
  - First step: packages/channel-ms365/.../tests/adapter.test.ts, describe Ms365ChannelAdapter page byte budget (AC-1 delta, AC-2 bootstrap, AC-3 import): red before the fix, green after. All 145 channel-ms365 tests pass; yarn typecheck green.
- [ ] 👤 #14129 refactor(core,telemetry): remove past-due and 0.12.0-eligible deprecated bridges — risk high · priority low · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Removes 9 past-due and 0.12.0-eligible `@deprecated` compatibility bridges in `@open-mercato/core` and `@open-mercato/telemetry` (all verified already deprecated in v0.11.0), migrates all remaining in-repo callers/tests/docs to their canon…
  - First step: node scripts/check-deprecations.mts — pass (0 violations, 0 stale across 12,775 files; --report=0.12.0 shows only the 13 out-of-scope tags).

**record_locks**

- [ ] 👤 #13344 fix(recordlocks): authorize and deep-link time-entry conflict notifications (8236) — risk high · priority medium · issues #8236 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: The original running-timer freeze reported in 8236 was fixed by 6409 (3709b4c375), which is on main, release/v0.11.x, and release/v0.10.x. Fixing 8236 and validating TC-LOCK-STAFF-time-entry-notification.spec.ts in CI uncovered and resolve…
  - First step: Round 2 packages/enterprise: jest --config jest.config.cjs on lib/tests/config.test.ts, lib/tests/notificationHelpers.test.ts, tests/recordReadAccess.test.ts, tests/recordLockService.test.ts, tests/config.test.ts (all passed; earlier full…

**assisted-selling**

- [ ] 👤 #13367 feat(assistedselling): retention, erasure and idle-close for selling conversations — risk high · priority medium · issues #8462 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Selling conversations store buyer text. This PR closes idle conversations, erases closed ones after the store's retention period, and erases or anonymises them when the basket, the buyer or the staff user is deleted or a GDPR erasure reque…
  - First step: Unit: `@open-mercato/assisted-selling`, 20 suites and 231 tests, covering the erase routine, the subscribers, the sweepers, the workers, scheduling and setup, the upgrade action, and privacy erase.

**currencies**

- [ ] 👤 #13501 fix(recordlocks): restore authorized CRM notification fields (13499) — risk high · priority medium · issues #13499 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13501#issuecomment-7897239190)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Resolve known CRM audit sections against the current typed Customer Entity, Deal or profile. Company and person profiles use the same canonical field-policy entity IDs as their detail routes. Apply the recipient’s field projection to each…

**customer_groups**

- [ ] 👤 #13535 feat(customergroups): let modules add sections to customer credit panels — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/13535#issuecomment-7903301781)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Refs 8421. Modules can add sections below the credit settlement notice on a company or person page. The cart and conversation detail pages from the original report are absent from main, so the issue remains open.
- [ ] 👤 #14037 feat(customergroups): expose CrudForm extension host on Commercial terms form — risk high · priority medium · issues #11694 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Exposes the canonical CrudForm UMES extension host on the Customer Groups Commercial terms form (CustomerGroupTermsSection) so external modules can add fields, hide existing fields, and reorder fields without replacing the section or edit…
  - First step: yarn build:packages && yarn generate && yarn build:packages — passed
- [ ] 👤 #14026 perf(customergroups): resolve the portal approval audience once per company per expiry tick — risk high · priority low · issues #8461 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14026#issuecomment-7980439815)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes 8461.

**promotions**

- [ ] 👤 #14108 fix(promotions): floor fractional quantities in unit selection (13922) — risk high · priority medium · issues #13922 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Under appliesto: 'unit', buildUnitCandidates previously looped for (let unitIndex = 0; unitIndex < Number(item.quantity); unitIndex += 1), rounding fractional quantities upward (e.g., 1.0001 produced 2 unit candidates, 0.5 produced 1, 2.5…
  - First step: packages/promotions/src/modules/promotions/lib/tests/unit-selection.test.ts:
- [ ] 👤 #14165 fix(promotions): evaluate per-unit selection in O(lines) and cap evaluate item quantities (13921) — risk high · priority medium · issues #13921 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14165#issuecomment-7989714211)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: O(lines) per-unit selection (packages/promotions/src/modules/promotions/lib/unit-selection.ts): Replaced per-unit UnitCandidate array expansion, full-unit sorting, and the inner while loop in selectUnitsForUnitTarget with line-level sortin…

**gateway-stripe**

- [ ] 👤 #14110 fix(gateway-stripe): use Stripe minor-unit factors for 3-decimal currencies and UGX (13923) — risk high · priority medium · issues #13923 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: packages/gateway-stripe/src/modules/gatewaystripe/lib/shared.ts: Removed UGX from ZERODECIMALCURRENCIES (keeping Stripe's 15 zero-decimal currencies including MGA). Added THREEDECIMALCURRENCIES (BHD, JOD, KWD, OMR, TND) with factor 1000 an…
  - First step: jest --config packages/gateway-stripe/jest.config.cjs --runInBand --silent: 15 passed / 15 total suites, 274 passed / 274 total tests

**shipping_carriers**

- [ ] 👤 #14144 feat(shippingcarriers): show dispatch history and warn before repeat shipments — risk high · priority medium · issues #3562, #3563 · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Supersedes 10043

**scheduler**

- [ ] 👤 #14175 fix(scheduler): show organization-scoped schedules under All organizations (14172) — risk high · priority medium · issues #14172 · steps: PR description
  - Why: merged with needs-human-qa; qa-approved has no qualifying human grant
  - What changed: When a user with tenant-wide organization access (organizations: null) switches the topbar organization switcher to All organizations (omselectedorg=all), GET /api/scheduler/jobs previously returned zero organization-scoped schedules. buil…
  - First step: yarn turbo run build --filter=`@open-mercato/scheduler...` --filter=`@open-mercato/cache...` — passed
- [ ] 👤 #14176 fix(scheduler): resolve organization scope on single-schedule routes (5385) — risk high · priority medium · issues #5385 · steps: PR description
  - Why: merged with needs-human-qa; qa-approved has no qualifying human grant
  - What changed: Single-schedule endpoints (POST /api/scheduler/trigger, GET /api/scheduler/jobs/[id]/executions, and GET /api/scheduler/queue-jobs/[jobId]) previously evaluated organization access solely against the static JWT auth.orgId, causing two-way…
  - First step: Built `@open-mercato/scheduler` and its workspace dependencies (`@open-mercato/cache`, `@open-mercato/shared`, `@open-mercato/events`, `@open-mercato/queue-provider-bullmq`, `@open-mercato/queue`).

**channel_ses**

- [ ] 👤 #14188 fix(channelses): restrict SES to tenant scope, require server identity opt-in, and budget test-send (13915) — risk high · priority medium · issues #13915 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14188#issuecomment-8133923093)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Previously, `@open-mercato/channel-ses` omitted channelScope and validateCredentials and unconditionally created SESv2Client({ region }) using the server's ambient AWS credential chain. Because POST /api/communicationchannels/channels/conn…

**messages**

- [ ] 👤 #14217 fix(messages): restrict action commands to message types and visible objects (13916) — risk high · priority medium · issues #13916 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14217#issuecomment-8004692905)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Previously, any user with messages.compose could attach arbitrary allowlisted commandId values (such as staff.leave-requests.accept) inside actionData.actions with a deceptive label (e.g. "Got it" on a "Lunch menu" message) and pass source…
- [ ] 👤 #14474 feat(perf-seed): add seed-perf CLI fixture seeders for staff, ledger, warrantyclaims, and messages — risk high · priority medium · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Adds deterministic mercato seed-perf CLI performance fixture seeders for 4 modules — staff, ledger, warrantyclaims, and messages — built on the shared `@open-mercato/shared`/lib/perfSeed kit (perf-v1 tiers XS/S/M/L, sha256+mulberry32 PRNG…
  - First step: yarn build:packages → passed (135/135 packages)
- [ ] #13684 feat(messages): clarify All folder bulk actions and draft status display — risk medium · priority low · issues #1976 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Addresses both UX clarity items from 1976 using the presentation-only options explicitly offered in the issue and preserved in .ai/runs/2026-11-15-qa-reported-list-clarity.md (merged via 12889):
  - First step: yarn workspace `@open-mercato/core` jest src/modules/messages/components/tests/DefaultMessageListItem.test.tsx src/modules/messages/components/tests/MessagesInboxPageClient.test.tsx src/modules/messages/components/tests/useMessagesInboxBul…

**security**

- [ ] 👤 #14238 fix(security): enforce per-feature organization scope across MFA enforcement, sudo, and user routes (13901) — risk high · priority medium · issues #13901 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: An administrator whose security role is restricted to specific organizations could create, update, delete, or read compliance for tenant-wide or other-organization MFA enforcement policies, write tenant-wide sudo configurations, inspect/re…
  - First step: Added and updated unit tests covering mixed org-B-limited security roles + unrestricted employee roles, descendant organizations, portal-only managers, and unrestricted controls (yarn workspace `@open-mercato/enterprise` test src/modules/s…
- [ ] 👤 #14241 fix(security): return wrong-code and attempts-exhausted errors during email OTP setup (14234) — risk high · priority low · issues #14234 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes three issues during Email OTP MFA setup on /backend/profile/security/mfa/otpemail:
  - First step: yarn build:packages && yarn generate && yarn build:packages — passed

**onboarding**

- [ ] 👤 #14251 fix(onboarding): set password and confirm details on email verification (13918) — risk high · priority medium · issues #13918 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Previously, anyone who knew a victim's email address could submit /onboarding first with an attacker-chosen password; OnboardingService.createOrUpdateRequest hashed and stored that password on the onboardingrequests row, and GET /api/onboa…
  - First step: Passed locally on 6a462c3d18: yarn build:packages && yarn generate && yarn build:packages, yarn workspace `@open-mercato/onboarding` test (47 suites, 323 tests), yarn workspace `@open-mercato/onboarding` typecheck, yarn workspace `@open-me…
- [ ] 👤 #14507 fix(onboarding): stop erasure preview from revealing accounts in other tenants — risk high · priority low · issues #13935 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: onboardingexistingaccountnotices is an installation-wide anti-enumeration notice throttle table with no tenantid column. Previously, deleteOnboardingRequestsForUser queried and deleted rows from this table by emailHash during tenant subjec…
  - First step: yarn workspace `@open-mercato/onboarding` test — 49 suites, 347 tests passed
- [ ] #14525 fix(onboarding): prevent anonymous free text and links in outbound onboarding emails (13976) — risk high · priority low · issues #13976 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Prevents anonymous onboarding callers from injecting arbitrary free text, phishing sentences, clickable URLs/domains, or control characters into outbound onboarding emails sent from the operator's address.
  - First step: yarn install --immutable && yarn build:packages && yarn generate && yarn build:packages — passed (135/135 packages)

**integrations**

- [ ] 👤 #14411 fix(paymentgateways): isolate webhook rate-limit buckets without a trusted proxy (13897) — risk high · priority medium · issues #13897 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14411#issuecomment-8097581862)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: With the default RATELIMITTRUSTPROXYDEPTH=0, getClientIp() returns null, causing unauthenticated webhook and public payment-redirect endpoints to fall back to a shared pre-verification bucket ( :unknown / :unknown). About 60 anonymous unsi…

**enterprise-storage-cloudflare-r2**

- [ ] 👤 #14414 fix(storages3): restrict operator AWS identity and bucket overrides on partitions — risk high · priority medium · issues #13881 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Prevents organization admins from making attachment partitions (or scoped storage calls) use the operator's AWS/cloud identity or direct operator credentials at arbitrary buckets.
  - First step: Strictly backend-only: Zero UI files (.tsx, .css, .scss, packages/ui/, components/, frontend/) were modified; browser screenshot QA is not applicable (skip-qa automated-verification exemption applies per .ai/docs/pr-workflow.md).

**enterprise-storage-azure-blob**

- [ ] 👤 #14731 fix(storageazureblob): restrict operator container overrides on partitions (14665) — risk high · priority medium · issues #14665 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Prevents non-superadmin organization administrators from pointing an azure-blob attachment partition at an arbitrary container in the operator's Azure Storage account while signing uploads with the operator's Azure credentials, closing the…
  - First step: Strictly backend-only: Zero UI files (.tsx, .css, .scss, packages/ui/, components/, frontend/) modified; browser screenshot QA skipped.

**ai-assistant**

- [ ] 👤 #14757 fix(ai-assistant): resolve AI models by most-specific precedence — risk high · priority medium · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Changes AI model resolution precedence in `@open-mercato/ai-assistant` to follow "most specific wins" (Option A), aligning runtime execution with the Settings UI promise, and adds org → tenant fallback to AiAgentRuntimeOverrideRepository.g…
  - First step: Jest (9 suites including AiAgentRuntimeOverrideRepository.test.ts, model-factory.test.ts, agent-runtime.test.ts, api/settings, api/ai/agents/[agentId]/models, api/ai/chat, provider-scoped-dispatch): 9/9 suites, 279/279 tests passed.

**gateway_stripe**

- [ ] 👤 #14420 fix(gatewaystripe): refuse empty webhook secret on save, health check, and verification — risk high · priority low · issues #13941 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Refuses blank/empty/whitespace Stripe webhook signing secrets across webhook verification, Stripe credential saving, and Stripe health checks so forged webhooks signed with an empty key can no longer mark pending payments as captured — inc…
  - First step: yarn workspace `@open-mercato/gateway-stripe` test — 18 suites, 324 tests passed (webhook-handler.test.ts, webhook-route.stripe-events.test.ts, health.test.ts, credentials-validator.test.ts)

**data_exit**

- [ ] 👤 #14484 fix(privacy): resolve erasure permissions in request organization (13934) — risk high · priority low · issues #13934 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Approving, retrying, or previewing a privacy erasure request previously evaluated the action-specific Data Exit permission (such as dataexit.subjectdelete) against the caller's current session organization ACL (resolvePrivacyStaffRequest),…
  - First step: yarn build:packages && yarn generate && yarn build:packages — passed (135/135 tasks).
- [ ] 👤 #14485 fix(dataexit): restrict SSE client payload fields on erasure and run events (13936) — risk high · priority low · issues #13936 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Authenticated staff users without dataexit permissions can subscribe to GET /api/events/stream, which checks login/tenant/organization scope rather than module RBAC features. Previously, dataexit.subjecterasure.{requested,completed,incompl…
  - First step: yarn build:packages && yarn generate && yarn build:packages — passed (135/135 packages, no tracked generated-file drift).

**staff**

- [ ] 👤 #14491 fix(staff): require staff.timesheets.rates.view for time-entry rate overrides (13984) — risk high · priority low · issues #13984 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Enforces staff.timesheets.rates.view in the entry's target organization whenever a caller attempts to set or clear rateOverrideAmount (or its exact-decimal sibling rateOverrideAmountExact) across single-entry create, single-entry update, a…
  - First step: Added command unit tests in packages/core/src/modules/staff/commands/tests/timesheets-entries-rate-acl.test.ts covering create, update, duplicate, target-organization scoping, wildcard grants (staff., ), fail-closed RBAC errors, rateOverri…
- [ ] #13229 fix(staff): cap leave-request date range before expanding it into availability rules — risk medium · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/13229#issuecomment-7909652592)
  - Why: QA approval is stale or its tested head is unverified
  - What changed: A leave request's date range had no upper bound. On approval, acceptLeaveRequestCommand expanded the range one day at a time and persisted one PlannerAvailabilityRule per day in a single transaction, so 1970-01-01..2999-12-31 meant ~376k i…
- [ ] #13757 fix(staff): use genitive plural entity label for filtered empty time entries (9263) — risk low · priority low · issues #9263 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13757#issuecomment-7935231057)
  - Why: labelled qa-batch-check
  - What changed: On the Polish UI, filtering /backend/staff/time-tracking/entries down to zero matches displayed "Brak Wpisy czasu spełniających te filtry" instead of "Brak wpisów czasu spełniających te filtry".

**ecommerce**

- [ ] 👤 #14501 fix(ecommerce): restrict anonymous storefront search to public product fields — risk high · priority low · issues #13949 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14501#issuecomment-8111517448)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: All SearchOptions / SearchStrategy / LogicalRankedSearchInput / FullTextSearchQuery / FullTextSearchDriver additions are strictly optional and additive per BACKWARDCOMPATIBILITY.md: Shared search contracts (packages/shared/src/modules/sear…

**create-app**

- [ ] 👤 #6913 fix(create-app): stop linking .github/skills for GitHub Copilot — risk medium · priority medium · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: On a default Windows install (no Developer Mode, not an administrator), choosing GitHub Copilot in create-mercato-app crashes setup. That includes --agents all. Reproduced on develop at 7187041c2:
  - First step: node --import tsx --test src/setup//.test.ts src/setup/.test.ts: 50/50.

**translations**

- [ ] #13628 fix(translations): fit the Translate dialog on narrow screens and label its inputs — risk medium · priority medium · issues #10515, #10517 · steps: none written, see what changed
  - Why: labelled qa-batch-check
  - What changed: Supersedes 10645

**dictionaries**

- [ ] #14033 fix(dictionaries): surface duplicate-key error under the Key field (9271) — risk medium · priority medium · issues #9271 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: When creating a dictionary whose key is already used (by an active, archived, or soft-deleted dictionary), the Create dictionary dialog now surfaces the server's localized duplicate-key 409 message directly under the Key field (aria-invali…
  - First step: yarn workspace `@open-mercato/core` test src/modules/dictionaries/ — 31 suites, 199 tests passed

**.yarnrc.yml**

- [ ] 👤 #14724 fix(deps): patch node-forge hostname verification (GHSA-9qhm-wq3j-j774) — risk low · priority high · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: open-mercato/open-mercato main still resolved node-forge 1.4.4, which is inside GHSA-9qhm-wq3j-j774 / CVE-2026-159117 (=1.4.3 <1.5.0). The default forge.http / forge.xhr verify callback compared the URL host only with the certificate commo…
  - First step: yarn why node-forge → `@parse/node-apn`@6.5.0 resolves node-forge@1.5.0

## 🔍 Spot check (68)

**entities**

- [ ] #11625 fix(entities): scope batch metadata to the selected organization — risk high · priority high · issues #11497 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: Batch entity metadata and field definitions use the same authorized organization and tenant. The scope also applies to the metadata lock, mutation guards, and cache invalidation. The batch rejects an unauthorized scope before starting muta…
  - First step: Core workspace unit tests passed (40 tests across four suites). They cover metadata creation and updates in the approved organization, denied scopes, and transaction rollback.
- [ ] #13579 fix(entities): pass server entity column options to encryption field picker (7957) — risk high · priority medium · issues #7957 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: Root cause: EncryptionManager ("use client") called getEntityFields(entitySlug) from generated/entity-fields-registry, which is only populated at server bootstrap (packages/shared/src/lib/bootstrap/factory.ts:79) and is always empty in the…
  - First step: Added packages/core/src/modules/entities/backend/config/encryption/tests/page.test.tsx (2 tests) — verifies plain deduplicated column names keyed by selectable entityId, exclusion of reserved/empty/missing entities, and safe empty map when…
- [ ] #13601 fix(entities): validate integer/float custom fields by kind and let numeric custom fields be cleared (13538) — risk high · priority medium · issues #13538 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13601#issuecomment-7940716253)
  - Why: UI change with no recorded QA evidence
  - What changed: Fixes 13538

**sso**

- [ ] #12686 fix(sso): require explicit local roles for new mappings (12683) — risk high · priority high · issues #12683 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: The SSO role-mapping editor opens with an empty local-role selector. Adding a mapping requires an explicit selection. After Add succeeds, the selector clears for the next mapping.
  - First step: Local enterprise Jest passed both SSO configuration page suites (13 tests). On the previous UI the new test failed because the selector held the first returned inert role.
- [ ] #14240 fix(sso): require fresh client secret when issuer or client ID changes (13905) — risk high · priority medium · issues #13905 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: Previously, PUT /api/sso/config/:id (SsoConfigService.update) allowed changing the OIDC issuer or clientId without re-entering clientSecret while a write-only secret was already stored (clientSecretEnc). On the next SSO login, the server w…
  - First step: yarn build:packages && yarn generate && yarn build:packages — passed

**checkout**

- [ ] #12739 fix(checkout): scope pay links to the selected organization (12725) — risk high · priority high · issues #12725 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: Fixes 12725
  - First step: yarn typecheck in packages/checkout: passed, including the new spec.

**guided_tours**

- [ ] #12748 fix(guided-tours): scope tour progress to selected organization (12730) — risk high · priority high · issues #12730 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12748#issuecomment-7767875438)
  - Why: UI change with no recorded QA evidence
  - What changed: packages/guided-tours/src/modules/guidedtours/lib/route-context.ts: replaced resolveActiveOrganizationId(auth) with resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req }), mapping CrudHttpError rejections (403/422) in…

**wms**

- [ ] #12760 fix(wms): refresh the putaway queue on organization switch (12727) — risk high · priority high · issues #12727 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: The putaway queue refreshes when the active organization changes. It clears the previous organization's rows, dialogs, label lookups and optimistic-lock state while the new queue loads. Pagination, sorting and filtering keep their existing…
  - First step: Local Jest, 29 tests passed across five focused WMS suites. The component regression in wmsListPagesBackgroundRefetch.test.tsx uses the real organization-scope change event with fixture responses for two organizations. It checks immediate…
- [ ] #12771 fix(wms): harden organization/permission scoping, location integrity guards, and stock KPI accuracy — risk high · priority high · issues #9766, #9769, #11148, #11452, #11608, #11609, #11630, #11680, #11781, #11787, #12198, #12508, #12510, #12716, #12727 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: Consolidates 15 verified, still-relevant open WMS security, permission, location-integrity, KPI accuracy, and UI export bug-fix PRs into a single conflict-free PR against main, preserving full credit to all original authors via git Co-auth…
  - First step: Local Validation Gate (runner: local): yarn generate, yarn build:packages, yarn i18n:check-sync, yarn i18n:check-values --baseline, yarn i18n:check-usage, yarn template:sync, yarn logger:check-console, yarn check:client-boundaries, yarn ty…
- [ ] #13188 fix(wms): bind cycle count performedBy to the authenticated actor — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/13188#issuecomment-7916337221)
  - Why: UI change with no recorded QA evidence
  - What changed: POST /api/wms/inventory/cycle-count wrote a client-supplied performedBy into the cycle-count inventory movement, so a user with wms.cyclecount could attribute a stock reconciliation to another employee or any UUID. The backend Cycle Count…
- [ ] #10635 fix(wms): send the lot ID when reserving stock from a selected lot (10091) — risk medium · priority high · issues #10091 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: In WMS → Inventory → Reserve, picking a lot made the reservation fail with "Validation failed" (400), so stock could not be reserved from a chosen lot. Since 10866 the lot is optional on main, so reserving without one works; choosing one s…
  - First step: build:packages, generate, build:packages, i18n:check-sync, i18n:check-usage and test (124/124 tasks) pass on 4d0068d0c0. The only later code change simplifies ReserveInventoryDialog.test.tsx; typecheck and build:app pass on b7f94fe164, and…
- [ ] #12647 fix(wms): validate planned ASN staging locations — risk medium · priority medium · issues #11575, #11846, #11847, #11848 · steps: none written, see what changed
  - Why: UI change with no recorded QA evidence
  - What changed: Supersedes 11576
- [ ] #14454 fix(wms): refresh WMS location and lot detail pages after Adjust inventory — risk medium · priority medium · issues #7958 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: Fixes 7958.
  - First step: yarn workspace `@open-mercato/core` test -- "src/modules/wms/components/backend/tests/(AdjustInventoryDialogCycleCountWizardDialogwmsDetailPages)" — 11 suites, 46 tests passed
- [ ] #9755 fix(wms): explain a missing Dock or Staging location when receiving ASN lines (9746) — risk medium · priority low · issues #9746 · [QA steps](https://github.com/open-mercato/open-mercato/pull/9755#issuecomment-6948552412)
  - Why: adds UI files (packages/core/src/modules/wms/components/backend/StagingLocationMissingHint.tsx); UI change with no recorded QA evidence
  - What changed: To receive an ASN line with a passed QC result, the user must pick a staging location. The picker only offers locations of type Dock or Staging (loadStagingLocationOptions). Until now, a warehouse without such a location showed only "No re…
- [ ] #9770 fix(wms): clear Create ASN field errors when the field changes (9748) — risk medium · priority low · issues #9748 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: Closes 9748
  - First step: CreateAsnDialog.test.tsx: two new regression tests. One checks that the warehouse and variant errors clear when those fields change (and the other field's error stays). The other checks that the quantity error clears when the quantity chan…
- [ ] #9771 fix(wms): unify Polish location types, descriptions and putaway naming (9756) — risk medium · priority low · issues #9756 · [QA steps](https://github.com/open-mercato/open-mercato/pull/9771#issuecomment-6951665365) (1×P0)
  - Why: UI change with no recorded QA evidence
  - What changed: Polish-speaking WMS users saw location types in English in the "Add location" form (Zone, Aisle, Rack…) and as raw values (rack, bin, dock) in the locations table. Several screen descriptions mixed Polish with English terms (phase 1, bucke…
  - First step: P0 /backend/wms/locations: the Type column shows Polish names (Regał, Alejka, Lokalizacja, Dok…), not rack/bin/dock. "Dodaj lokalizację" → the Typ select lists Strefa, Alejka, Regał, Lokalizacja, Gniazdo, Dok, Bufor przyjęcia. Saving a loc…

**agent_orchestrator**

- [ ] #12800 fix(agentorchestrator): tenant-wide settings require tenant-wide authority — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/12800#issuecomment-7783783600)
  - Why: adds UI files (packages/enterprise/src/modules/agent_orchestrator/components/TenantWideReadOnlyNotice.tsx); UI change with no recorded QA evidence
  - What changed: Agent Orchestrator stores five settings once per tenant: auto-approval, trace capture, OTel export, web search, and model price overrides. Every organization in the tenant uses them. Until now, the routes checked the ACL of the selected or…
- [ ] #13574 fix(agentorchestrator): gate milestone workflow lookup on view permission (13571) — risk high · priority medium · issues #13571 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13574#issuecomment-7910031436)
  - Why: UI change with no recorded QA evidence
  - What changed: Fixes 13571
- [ ] #13588 fix(agentorchestrator): gate optional catalog fetches on view permissions in process definitions page (13575) — risk high · priority medium · issues #13575 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: Users with agentorchestrator.processes.manage (or agentorchestrator.processes.) who do not hold agentorchestrator.agents.view and/or workflows.definitions.view previously hit 403 Forbidden responses, spurious Access Denied flash banners, a…
  - First step: yarn build:packages — passed (134/134)
- [ ] #12670 feat(agentorchestrator): verify evidencequote against tool results and citable sources — risk medium · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12670#issuecomment-7741819703)
  - Why: feature with UI changes
  - What changed: Agents analyzing long attachments (e.g. via attachments.getdocumentsections) or CRM/ERP records fetched during a run previously could not use the built-in evidencequote integrity rule, because source only accepted { input } and { fromItem…
- [ ] #13262 fix(agent-orchestrator): show readable labels when Caseload agent names are missing — risk low · priority low · [QA steps](https://github.com/open-mercato/open-mercato/pull/13262#issuecomment-7864336474)
  - Why: UI change with no recorded QA evidence
  - What changed: Caseload uses a translated fallback when the agent directory has no display name. It keeps case references visible, excludes missing names from the Agent filter, and only attributes recommendations to a named agent. Refreshing the queue di…

**staff**

- [ ] #13001 fix(staff): redisplay custom time entry rate with the locale decimal separator (8768) — risk high · priority high · issues #8768 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13001#issuecomment-7814178718)
  - Why: UI change with no recorded QA evidence
  - What changed: Supersedes 9047
- [ ] #13310 fix(staff): show real entry author and restore backfilled segments on legacy undo (9080) — risk high · priority medium · issues #9080 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: Addresses the two remaining defects reported in 9080 (the third — editing a taskless project-only timer entry requiring a task — was already fixed on main via resolveTimeEntryDialogMode and is now pinned by both unit and integration tests):
  - First step: Targeted Jest unit tests (packages/core/jest.config.cjs): 115/115 passed across:
- [ ] #14111 fix(staff): gate project rate, currency, and budget fields on rates.view — risk high · priority medium · issues #13890 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: Scope is strictly limited to packages/core/src/modules/staff/:
  - First step: src/modules/staff/api/timesheets/time-projects/tests/route.money.test.ts (new): covers callers with rates.view and wildcards (staff.timesheets., staff., ), callers without rates.view (list, ?ids=, CSV page & full export, RBAC lookup failur…

**workflows**

- [ ] #12610 fix(workflows): align code-defined workflow types and builder with engine (12600) — risk high · priority medium · issues #12600 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12610#issuecomment-7716185117)
  - Why: UI change with no recorded QA evidence
  - What changed: Module authors defining workflows in workflows.ts via defineWorkflow() could not use SETVARIABLE or INVOKEAGENT activities, per-activity timeoutMs, step milestone / errorDirective, transition condition / kind / outcomeKind, or definition c…
- [ ] #13692 feat(workflows): label Work Inbox detail link "Open to complete" — risk low · priority low · issues #7892 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13692#issuecomment-7930394854)
  - Why: feature with UI changes; UI change with no recorded QA evidence
  - What changed: Addresses 7892 using Option 3 ("Open to complete"), keeping the change minimal and aligned with the merged list-clarity plan in .ai/runs/2026-11-15-qa-reported-list-clarity.md (PR 12889):

**customers**

- [ ] #12876 fix(customers): respect canEdit in TagsSection autoSave mode and gate tag editing (12871) — risk high · priority medium · issues #12871 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12876#issuecomment-7783387242)
  - Why: UI change with no recorded QA evidence
  - What changed: Restricted CRM viewer roles (without customers.activities.view / customers.activities.manage) opening /backend/customers/people/{id} or /backend/customers/companies/{id} previously triggered a background 403 from GET /api/customers/tags?pa…
- [ ] #13389 fix(customers): enforce optimistic locking on role reassignment (8869) — risk high · priority medium · issues #8869 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: Prevents changing a CRM entity role assignee from an outdated dialog or inline lookup from silently overwriting another admin's reassignment. Built directly on top of 13334 (roleMutationError.ts and stale-refresh handling).
  - First step: Targeted Jest (8 suites, 86 tests): PASS (entity-roles.test.ts, roleMutationError.test.ts, RolesSection.test.tsx, RoleAssignmentRow.test.tsx, AssignRoleDialog.test.tsx, companies/[id]/roles/tests/route.test.ts, optimistic-lock-ui-coverage.…
- [ ] #13157 fix(ci): stabilize unit, company tab-sync, and integration test root causes — risk medium · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/13157#issuecomment-7849122831)
  - Why: UI change with no recorded QA evidence
  - What changed: Eliminates the root causes behind failing and recurring flaky checks across recent main CI runs (50301907744, 50318988389, 50323031418, 50322275491, and live ci-full run 50347563752), with ci-full enabled so the full suite verifies every c…
- [ ] #13334 fix(customers): surface role save errors, refresh stale cards, and validate roleType/userId (8880) — risk medium · priority medium · issues #8880 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13334#issuecomment-7872079519)
  - Why: UI change with no recorded QA evidence
  - What changed: Addresses the remaining CRM entity-role defects reported in 8880 (keeping changes scoped strictly to packages/core/src/modules/customers/, excluding ai-agents.ts and ai-tools.ts, and avoiding overlap with open PR 13270):
- [ ] #14035 fix(customers): reject decimal deal probabilities without rewriting input (9307) — risk medium · priority medium · issues #9307 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: Stops silently rewriting typed probability values on the Create Deal form (CreateDealForm): removes sanitizeProbability (which stripped non-digits via raw.replace(/\D/g, '') and clamped via Math.min(100, Number(digits)), turning 7.5 / 7,5…
  - First step: Unit tests (`@open-mercato/core`): 7 suites, 131 tests passed (dealNumericInput.test.ts, dealFormSchema.test.ts, CreateDealForm.probability.test.tsx, CreateDealForm.test.tsx, CreateDealForm.stageProbability.test.tsx, DealDetailsFields.test…
- [ ] #14505 fix(customers): surface timeline drawer guard errors, label closing modals for timeline, and harden header contrast (9419) — risk medium · priority medium · issues #9419 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14505#issuecomment-8112249400)
  - Why: UI change with no recorded QA evidence
  - What changed: Resolves the remaining issues reported in 9419 on the Deals Timeline page and adds regression coverage for all four items:
- [ ] #13121 fix(customers): prevent calendar timezone footer hydration mismatch — risk low · priority medium · issues #13094 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13121#issuecomment-7846830580)
  - Why: UI change with no recorded QA evidence
  - What changed: When date settings leave the timezone unset, the calendar footer resolved the server’s runtime timezone during SSR and the browser’s timezone during hydration. A UTC server and Warsaw browser therefore produced different text and React dis…

**ai_assistant**

- [ ] #13333 fix(ai-assistant): handle lost cancel races with 409 and show lost-claim message (8875) — risk high · priority medium · issues #8875 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13333#issuecomment-7872543525)
  - Why: UI change with no recorded QA evidence
  - What changed: Fixes all 3 items from 8875 on a clean branch off origin/main (b384c4819b):
- [ ] #13762 fix(ai): reject dot-segment deep-link conversation ids (13570) — risk medium · priority high · issues #13570 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: Adds a shared parseSafeConversationId / isSafeConversationId validator in packages/ui/src/ai/conversation-id.ts rejecting empty/whitespace values, overlong values ( 128 chars, matching backend conversationIdParamSchema), raw/percent-encode…
  - First step: Runner: local (no compose app container running). Note: worktree had no local nodemodules and the environment's yarn heavy-shim v2 passes --tool which the installed cezar CLI rejects; ran Jest against the main repo's nodemodules via NODEPA…

**catalog**

- [ ] #13409 fix(catalog): accept common SKU formats (/, +, , spaces), reject only control characters (11343) — risk high · priority medium · issues #11343 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13409#issuecomment-7890234405)
  - Why: UI change with no recorded QA evidence
  - What changed: Fixes 11343. Product and variant SKUs were limited to [A-Za-z0-9-.], so real-world item codes such as AB-150/5, 1A2B3CABB, KIT-2+BASE or codes with inner spaces were rejected with 400. That blocked catalog imports from external systems.
- [ ] #13694 fix(catalog): localize variant price input display and placeholders — risk high · priority medium · issues #10006 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: Saved catalog variant prices in the "Prices" / "Ceny" section previously showed raw storage strings (e.g. 246.0000) and a hardcoded 0.00 placeholder regardless of the active UI locale or currency display precision.
  - First step: Unit tests (full catalog/ module — 214/214 suites, 2590 passed, 53 skipped):
- [ ] #14490 fix(catalog): prevent product saves from overwriting shared option templates (13983) — risk high · priority low · issues #13983 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: Employees with catalog.products.manage (and without catalog.settings.manage) could previously overwrite shared option schema templates whenever they saved a product linked to a shared template — both via direct PUT /api/catalog/products wi…
  - First step: Jest unit suites (products.optionSchema.test.ts, products.update.test.ts, products.create.test.ts, products.deleteUndo.test.ts, productForm.test.ts, plus all 53 catalog command/component suites — 837 passed).
- [ ] #12988 fix(catalog): load variant form when price kinds are empty (4908) — risk medium · priority medium · issues #4908 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12988#issuecomment-7824589179)
  - Why: UI change with no recorded QA evidence
  - What changed: Problem: EditVariantPage gated its variant-loading effect on priceKinds.length === 0. In organizations with zero configured price kinds (or when the price-kinds lookup failed and fell back to []), the variant fetch never ran and CrudForm r…
- [ ] #13249 fix(qa): resolve reported UI regressions across supported releases — risk medium · priority medium · issues #11222, #12224 · steps: none written, see what changed
  - Why: adds UI files (packages/core/src/modules/design_system/gallery/demos/localize-block-example.tsx); UI change with no recorded QA evidence
  - What changed: Catalog Services explains which teams, roles, people, and resources to add and how to allocate work. The Design System gallery localizes Business Blocks examples and the five Screen titles.
- [ ] #14054 fix(catalog): clear a category description from the edit form (10461) — risk medium · priority medium · issues #10461 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14054#issuecomment-7969027134)
  - Why: UI change with no recorded QA evidence
  - What changed: Supersedes 10636
- [ ] #13386 fix(catalog): use inline zod validation for canonical URL (3485) — risk medium · priority low · issues #3485 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13386#issuecomment-7874691197)
  - Why: UI change with no recorded QA evidence
  - What changed: packages/core/src/modules/catalog/components/products/ProductComplianceSection.tsx: switched catalog-product-compliance-canonical-url from type="url" to type="text" with inputMode="url". Keeps the mobile URL virtual keyboard, maxLength={50…
- [ ] #11281 fix(catalog): validate and localize service default prices (11219, 11221) — risk low · priority medium · issues #11219, #11221 · steps: none written, see what changed
  - Why: UI change with no recorded QA evidence
  - What changed: Services currently accepts a currency with no default price and then silently clears it. Its edit form also shows storage-format decimals on the Polish interface. This follow-up rejects either incomplete price/currency pair using the exist…
- [ ] #13369 fix(catalog): align service form labels with standard fields (11224) — risk low · priority low · issues #11224 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: Use the shared label primitive and field spacing token for all Work requirements and Default pricing labels in the Catalog service form. Check the rendered label spacing, size, weight and color against the Title field on desktop create and…
  - First step: Both new browser cases reproduced the typography mismatch on the unpatched main tip.
- [ ] #13403 fix(catalog): show the server's delete error in the product page variant list (12071) — risk low · priority low · issues #12071 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13403#issuecomment-7877502212)
  - Why: UI change with no recorded QA evidence
  - What changed: Fixes 12071.

**integrations**

- [ ] #13745 fix(integrations): validate credential fields against schema on save (5815) — risk high · priority medium · issues #5815 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13745#issuecomment-7930489657)
  - Why: UI change with no recorded QA evidence
  - What changed: Fixes 5815 by enforcing declared integration credential schema rules consistently across both the save API (PUT /api/integrations/:id/credentials) and the integration detail UI form (/backend/integrations/:id).

**apps**

- [ ] #13846 fix(staff): re-sync tenant header and preserve saved flash after tenant-change warning (7995) — risk high · priority medium · issues #7995 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13846#issuecomment-7947956427)
  - Why: UI change with no recorded QA evidence
  - What changed: After the "The tenant changed before the settings were saved. Nothing was saved." warning on /backend/staff/time-tracking/settings, two UI state bugs remained:
- [ ] #14232 fix(apidocs): cache OpenAPI and Markdown docs and add rate limiting (13914) — risk high · priority medium · issues #13914 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: Fixes 13914.
  - First step: Unit tests (packages/core/src/modules/apidocs/lib/tests/document.test.ts, packages/core/src/modules/apidocs/frontend/docs/api/tests/page.test.tsx, apps/mercato/src/app/api/docs/tests/routes.test.ts, packages/create-app/template/src/app/api…
- [ ] #14120 fix(ui): clear organization switcher loading after stale responses (12927) — risk medium · priority high · issues #12927 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14120#issuecomment-8001790463)
  - Why: UI change with no recorded QA evidence
  - What changed: Preserved commit ancestry from 13061 (8a3d0df9de64ba2628b6e530d7e4944866019e02) across apps/mercato/src/components/OrganizationSwitcher.tsx, packages/create-app/template/src/components/OrganizationSwitcher.tsx, and their mirrored Jest suit…

**audit_logs**

- [ ] #13865 fix(eudr): explain refused undo recovery and retire stale undo actions — risk high · priority medium · issues #9541 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13865#issuecomment-7954146843)
  - Why: UI change with no recorded QA evidence
  - What changed: Supersedes 9638

**ui**

- [ ] #14044 fix(ui): forward submit.ariaDescribedBy in FormActionButtons — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/14044#issuecomment-7968251386)
  - Why: UI change with no recorded QA evidence
  - What changed: Part of 12464.

**business_rules**

- [ ] #14461 fix(businessrules): handle duplicate and deleted Rule ID conflicts on create and update (7363) — risk high · priority medium · issues #7363 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: Fixes 7363
  - First step: Unit tests: yarn workspace `@open-mercato/core` test -- src/modules/businessrules/ --testPathIgnorePatterns='\.pg\.integration\.test\.ts$' (33/33 suites, 570 tests passing, including new API, command undo, create/edit/inline form, and 5-lo…
- [ ] #13303 fix(businessrules): show live rules, failed actions, eventType, and event entityId in execution logs (7360) — risk medium · priority medium · issues #7360 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: Fixes all four root causes behind inaccurate business rule execution logs on /backend/logs, /backend/logs/[id], and the underlying logs/subscriber paths:
  - First step: Unit tests:

**attachments**

- [ ] #13608 fix(attachments): omit thumbnailUrl for non-image files (13599) — risk high · priority low · issues #13599 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13608#issuecomment-7910834411)
  - Why: UI change with no recorded QA evidence
  - What changed: Users uploading or viewing non-image attachments (such as PDFs) on record Files tabs (AttachmentsSection) previously triggered HTTP 400 Unsupported media type requests to GET /api/attachments/image/:id/... on every upload and page load. Bo…

**auth**

- [ ] #14024 fix(auth): stop role-filter permission flashes for Users readers without role access (8481) — risk high · priority low · issues #8481 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14024#issuecomment-8019982191)
  - Why: UI change with no recorded QA evidence
  - What changed: Fixes 8481
- [ ] #14462 fix(auth,configs): localize load errors and add retry on time zone and date settings pages — risk medium · priority medium · issues #9909 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: Profile time zone (/backend/profile/time-zone): Always render the localized auth.profile.timeZone.errors.load message when loading fails (never raw err.message), guard against stale/unmounted loads with a request counter, and provide a loc…
  - First step: yarn --cwd packages/core test src/modules/auth/backend/profile/time-zone/tests/page.test.tsx src/modules/configs/backend/config/date-locale/tests/page.test.tsx (2 suites, 27 tests passed)
- [ ] #13761 fix(auth): set autocomplete="new-password" on user edit password field (10088) — risk low · priority high · issues #10088 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13761#issuecomment-7939303548)
  - Why: UI change with no recorded QA evidence
  - What changed: Set autoComplete: 'new-password' on the password field in packages/core/src/modules/auth/backend/users/[id]/edit/page.tsx (covers both "New Password" and invited-user "Set Password" states). Set autoComplete: 'new-password' on the password…

**inbox_ops**

- [ ] #14510 fix(inboxops): use system sender for incoming email messages (14000) — risk high · priority low · issues #14000 · [QA steps](https://github.com/open-mercato/open-mercato/pull/14510#issuecomment-8113437511)
  - Why: UI change with no recorded QA evidence
  - What changed: Incoming e-mails mirrored into the Messages module by inboxops previously attributed senderUserId to a real staff member — first by querying users.email in plain text without tenant filtering (matching arbitrary users across tenants when e…

**sales**

- [ ] #13842 fix(sales): exclude canceled and undispatched shipments from returnable quantity (3530) — risk medium · priority high · issues #3530 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13842#issuecomment-7947951200)
  - Why: UI change with no recorded QA evidence
  - What changed: Added shared isomorphic status predicates in packages/core/src/modules/sales/lib/shipments/status.ts: isActiveShipmentStatus(status) — excludes canceled / cancelled (trimmed, case-insensitive). Keeps pending, packed, dispatched, returned,…

**tooling / docs**

- [ ] #12992 docs(enterprise): reconcile deployment access design and prototype — risk medium · priority medium · steps: none written, see what changed
  - Why: adds UI files (.ai/prototypes/deployment-access/components.css, .ai/prototypes/deployment-access/index.html)
  - What changed: Consolidates 10536 at 35bac0b5b592a244e8e907cf537ab2c3a39601b0 into a current design/prototype proposal for Cloudflare and Vercel deployment access. Design only: no product/runtime/provider/CI/dependency/governance delivery.
- [ ] #12669 docs(calendar-sync): design provider setup in Calendar Hub — risk low · priority medium · steps: PR description
  - Why: adds UI files (.ai/prototypes/discovery/calendar-hub/revision-001/index.html)
  - What changed: Read the spec · Download the interactive mockup
  - First step: Local Chromium walkthrough at 375 and 1280 px and git diff --check passed. Consent and sync are simulated. Automated design review complete. Independent approval pending.
- [ ] #13850 docs(specs): Enterprise APM scalability-safe rate-limit overruns & attack visibility — risk low · priority medium · steps: PR description
  - Why: adds UI files (.ai/specs/enterprise/assets/enterprise-apm-rate-limit-overruns/mockup-01-rate-limits-under-attack.html, .ai/specs/enterprise/assets/enterprise-apm-rate-limit-overruns/mockup-02-overview-advisory-and-normal.html)
  - What changed: Adds an Enterprise-only Rate-Limit Overruns & Attack Visibility design extending Enterprise APM (13410 / open PR 13489). Today, tripped rate limits (429) and fail-closed limiter outages (503) leave no consolidated view for operators to tel…
  - First step: Spec audited against AGENTS.md, BACKWARDCOMPATIBILITY.md, .ai/qa/AGENTS.md, .ai/ds-rules.md, and open PR 13489; both major aggregation findings from review 6461560788 (HMAC admission budget vs heavy-hitter guarantee + 2K=128 arithmetic, an…
- [ ] #11480 docs(bookings): bookings module prototype, design round of 25 November — risk low · priority low · steps: PR description
  - Why: adds UI files (.ai/prototypes/bookings-module/components.css, .ai/prototypes/bookings-module/index.html)
  - What changed: The interactive design prototype for the bookings module, at the version reviewed in 8831 and attached there on 25 November. This is pre-implementation design material. No application code changes.
  - First step: node --test .ai/prototypes/bookings-module/prototype.test.mjs: 5 of 6 pass. The failing one still expects screen 16 ("Booking in minutes with a second participant"), which was removed in the 24 November round; the test and the README's scr…

**dictionaries**

- [ ] #13036 fix(dictionaries): show why an entry write was rejected — risk medium · priority medium · issues #9708, #9709 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13036#issuecomment-7821380539)
  - Why: UI change with no recorded QA evidence
  - What changed: Show the reason a dictionary entry create, edit, or delete was rejected when the server returns a business message. Keep the localized fallback for other errors and give the existing record-conflict UI precedence. Preserve the custom-field…

**planner**

- [ ] #13068 fix(planner): preserve availability hours in their declared timezone — risk medium · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/13068#issuecomment-7829789848)
  - Why: UI change with no recorded QA evidence
  - What changed: Expand timed date-specific Planner rules to their stored start and duration. Keep the existing day-override precedence and full-day leave behavior. Warn when rule or rule-set writes supply an unresolvable timezone. The compatibility window…
- [ ] #14083 fix(i18n): localize seeded leave reasons and sales payment methods — risk medium · priority low · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: Refs 11808
  - First step: yarn i18n:check-sync, yarn i18n:check-values --baseline, yarn i18n:check-usage: passed

**messages**

- [ ] #13371 fix(messages,sales): keep page heading accessible names clean — risk medium · priority medium · issues #5683 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: Closes 5683 (follow-up to PR 5543 review 5025540322, nit 2).
  - First step: Updated MessageHeader.test.tsx: asserts exact h1 accessible name 'Conversation subject', sole h1, no div inside h1, no Priority text or [aria-label^="Priority:"] inside h1, and screen.getByLabelText('Priority: High') remains visible outsid…

**customer_groups**

- [ ] #13727 fix(customer-groups): format inherited decimal terms hints with locale separator — risk medium · priority low · issues #11693 · [QA steps](https://github.com/open-mercato/open-mercato/pull/13727#issuecomment-7928162174)
  - Why: UI change with no recorded QA evidence
  - What changed: Format inherited decimal terms hints (approvalRequiredAbove and minOrderValue) in CustomerGroupTermsSection with the active interface locale's decimal separator by reusing useOptionalLocale and formatLocaleDecimalInput.

<details><summary>✅ All PRs in the range (895)</summary>

**sales** (36)

- #13496 fix(sales): preserve later document edits when refusing stale undo (13494) — by pkarw · merged 2026-12-21 · Must test
- #13008 fix(sales): refuse new shipments on orders whose payments were fully refunded (9289) — by pkarw · merged 2026-12-18 · Must test
- #13119 fix(sales): authorize every resolved dashboard organization — by pkarw · merged 2026-12-18 · CI + smoke only
- #13497 fix(sales): restore soft-deleted credit memos on undo (13492) — by pkarw · merged 2026-12-21 · Must test
- #13498 fix(sales): keep invoice and credit memo identities on redo (13493) — by pkarw · merged 2026-12-21 · Must test
- #13631 fix(sales): emit order-created events for quote conversion — by pkarw · merged 2026-12-22 · CI + smoke only
- #13702 fix(security): document rate-limit failure posture and harden quote/webhook guards (5083) — by pkarw · merged 2026-12-22 · Must test
- #14034 fix(sales): keep document lock state and version synced across order tabs (14013) — by pkarw · merged 2026-12-23 · Must test
- #14076 fix(sales): serialize ORM entities before CRUD cache sealing (14069) — by kmrosiek · merged 2026-12-23 · CI + smoke only
- #14224 fix(sales): dispatch order created staff notification asynchronously (14215) — by kmrosiek · merged 2026-12-26 · CI + smoke only
- #14494 fix(sales): enforce quantity guard and locking on shipment undo/redo and updates — by pkarw · merged 2026-12-27 · CI + smoke only
- #10984 fix(ui): handle project load failures and initialize line tax defaults — by open-mercato-maintenance · merged 2026-12-15 · Must test
- #12584 feat(sales): opt-in operation key makes sales.payments.create idempotent per order — by adeptofvoltron · merged 2026-12-15 · Must test
- #12742 feat(sales): add salesDocumentLookupService for checkout's sales reads — by adeptofvoltron · merged 2026-12-16 · CI + smoke only
- #12896 fix(sales): allow quantity undo on partially shipped lines — by open-mercato-maintenance · merged 2026-12-17 · Must test
- #12969 feat(sales): opt-in creation key makes order and quote creation idempotent — by adeptofvoltron · merged 2026-12-17 · Must test
- #13101 feat(sales): fenced order status transitions, a durable cancellation event and deferred staff notification for checkout — by adeptofvoltron · merged 2026-12-18 · Must test
- #13164 feat(sales): enforce a checkout quote's approval at public acceptance — by adeptofvoltron · merged 2026-12-19 · Must test
- #13313 fix(sales): undoing an order's creation or quote conversion emits sales.order.deleted, and redoing the creation emits sales.order.revived — by adeptofvoltron · merged 2026-12-19 · Must test
- #13328 perf(sales): batch shipment and payment reads for order snapshots (2979) — by pkarw · merged 2026-12-19 · CI + smoke only
- #13439 perf(sales): store document undo snapshots once (2980) — by pkarw · merged 2026-12-20 · Must test
- #13741 feat(sales): add deterministic seed-perf CLI for performance datasets — by kmrosiek · merged 2026-12-23 · CI + smoke only
- #14048 fix(sales): show pre-adjustment subtotal in document summary breakdown (5494) — by pkarw · merged 2026-12-23 · Must test
- #14075 fix(sales): add partial channelid and ordernumber trigram indexes on salesorders (14070) — by kmrosiek · merged 2026-12-23 · CI + smoke only
- #14134 feat(sales): enforce opt-in document workflow guards (3533) — by pkarw · merged 2026-12-23 · Must test
- #14392 feat(sales): migrate perfSeed to shared kit and add --link-existing — by kmrosiek · merged 2026-12-28 · Must test
- #14699 fix(sales): check note and document address write permissions in target organization (14640) — by pkarw · merged 2026-12-28 · CI + smoke only
- #14493 fix(sales): invalidate sent quote acceptance link on line and adjustment edits — by pkarw · merged 2026-12-27 · Must test
- #13759 fix(sales): stop LineItemDialog submit events from bubbling to outer document form (9178) — by pkarw · merged 2026-12-22 · Must test
- #13842 fix(sales): exclude canceled and undispatched shipments from returnable quantity (3530) — by pkarw · merged 2026-12-22 · Spot check
- #12761 fix(sales): require address line 1 when adding an additional address (8870) — by kmrosiek · merged 2026-12-16 · Covered by automatic QA
- #13271 fix(sales): localize quote email totals — by pkarw · merged 2026-12-19 · CI + smoke only
- #13300 fix(sales): fix additional-address mode flip, 404 key, duplicate options, focus, and a11y (8881) — by pkarw · merged 2026-12-21 · Must test
- #14524 fix(sales): hint accepted unit codes and fix localized unit placeholders — by pkarw · merged 2026-12-29 · Must test
- #14142 feat(sales): clarify document notes and team history (923) — by pkarw · merged 2026-12-23 · Must test
- #12902 fix(sales): quietly fall back when address settings are forbidden — by open-mercato-maintenance · merged 2026-12-17 · Covered by automatic QA

**agent_orchestrator** (34)

- #14059 fix(agentorchestrator): isolate browser sidecar options and allowlist adapter settings (13870) — by pkarw · merged 2026-12-23 · Must test
- #11016 fix(agent-orchestrator): make principal provisioning idempotent (8919) — by open-mercato-maintenance · merged 2026-12-15 · CI + smoke only
- #12517 fix(agentorchestrator): close PII encryption gaps, fix currencies, rollups, milestones, and indexes — by kmrosiek · merged 2026-12-15 · Must test
- #12800 fix(agentorchestrator): tenant-wide settings require tenant-wide authority — by kmrosiek · merged 2026-12-16 · Spot check
- #12803 fix(agentorchestrator): close write races in verdicts, process status, triggers and eval runs — by kmrosiek · merged 2026-12-16 · CI + smoke only
- #12149 fix(agentorchestrator): resolve instigator audit chain labels (12063) — by open-mercato-maintenance · merged 2026-12-16 · Must test
- #12410 fix(api): cover command-interceptor refusals across workspaces (5636) — by open-mercato-maintenance · merged 2026-12-14 · CI + smoke only
- #12614 fix(agentorchestrator): exclude errored eval suite runs from regression baseline (12596) — by kmrosiek · merged 2026-12-15 · CI + smoke only
- #12657 feat(agentorchestrator): trace export ledger, retention cursor table and audited auto-approval settings — by kmrosiek · merged 2026-12-15 · Must test
- #12659 refactor(agentorchestrator): store eval-set manifests in agentevalsetsnapshots — by kmrosiek · merged 2026-12-15 · Must test
- #12661 refactor(agentorchestrator): remove pre-GA backward-compatibility shims and dead aliases — by kmrosiek · merged 2026-12-15 · Must test
- #12697 refactor(agentorchestrator): promote run-level and guardrail columns onto agentruns and guardrail tables — by kmrosiek · merged 2026-12-15 · Must test
- #12741 fix(agentorchestrator): drop dead columns, fix Gated badge and trigger debounce, split proposal disposition — by kmrosiek · merged 2026-12-16 · Must test
- #12799 fix(agentorchestrator): decrypt process KPI reads, encrypt subject facets, small hardening — by kmrosiek · merged 2026-12-16 · CI + smoke only
- #12801 fix(agentorchestrator): index org-scoped query paths, scope cost-stats joins by org, fix AO docs drift — by kmrosiek · merged 2026-12-16 · CI + smoke only
- #12813 feat(enterprise): follow tenant date & time settings in enterprise screens — by pkarw · merged 2026-12-17 · Must test
- #12842 fix(agentorchestrator): refetch cockpit pages on top-bar organization switch (12823) — by kmrosiek · merged 2026-12-16 · Must test
- #13574 fix(agentorchestrator): gate milestone workflow lookup on view permission (13571) — by kmrosiek · merged 2026-12-22 · Spot check
- #13588 fix(agentorchestrator): gate optional catalog fetches on view permissions in process definitions page (13575) — by kmrosiek · merged 2026-12-22 · Spot check
- #14247 fix(agentorchestrator): enforce workflow grant authorization on single-agent process edits (13892) — by pkarw · merged 2026-12-24 · CI + smoke only
- #14328 refactor(agentorchestrator): add scoped DI agentRegistry and custom prefix guard — by kmrosiek · merged 2026-12-28 · Must test
- #14354 fix(agentorchestrator): quick wins for signal reason, pricing, eval runs/cases, and process outcome — by kmrosiek · merged 2026-12-28 · Must test
- #14410 fix(agentorchestrator): prevent quadratic token counting and rate-limit token estimates — by pkarw · merged 2026-12-27 · Must test
- #12603 feat(agentorchestrator): mark and filter eval runs in Traces (12597) — by kmrosiek · merged 2026-12-15 · Must test
- #12606 fix(agentorchestrator): search processes by idempotency key and subject id and fall back on blank subject label (12599) — by kmrosiek · merged 2026-12-15 · Must test
- #12613 fix(agentorchestrator): enqueue sampled live llmjudge for native runs (12609) — by kmrosiek · merged 2026-12-15 · Must test
- #12670 feat(agentorchestrator): verify evidencequote against tool results and citable sources — by kmrosiek · merged 2026-12-15 · Spot check
- #12809 fix(agentorchestrator): preserve completed status after pending proposals clear (12807) — by kmrosiek · merged 2026-12-16 · CI + smoke only
- #12814 fix(agentorchestrator): single-agent definition detail saves no longer 400 (12734) — by kmrosiek · merged 2026-12-16 · Covered by automatic QA
- #12837 fix(agentorchestrator): preserve unsaved section edits on process definition detail page (12822) — by kmrosiek · merged 2026-12-16 · Must test
- #12604 feat(agent-orchestrator): show run-level reasoning tokens on agent runs (12598) — by kmrosiek · merged 2026-12-15 · Must test
- #12714 fix(agent-orchestrator): hide verdicts on decided proposals (12060) — by open-mercato-maintenance · merged 2026-12-16 · Covered by automatic QA
- #12914 fix(agentorchestrator): parse /api/workflows/definitions data shape in process definitions picker — by kmrosiek · merged 2026-12-16 · Covered by automatic QA
- #13262 fix(agent-orchestrator): show readable labels when Caseload agent names are missing — by pkarw · merged 2026-12-19 · Spot check

**calendar_sync** (3)

- #14379 fix(customers): preserve CRM links, deal history, calendar events and quote recipients — by haxiorz · merged 2026-12-27 · Must test
- #14348 fix(di): mark remaining module di.ts registrars as process-safe (14347) — by kmrosiek · merged 2026-12-28 · Must test
- #14585 fix(auditlogs): enforce owner checks when replaying private message, channel, and calendar actions (13937) — by pkarw · merged 2026-12-28 · CI + smoke only

**wms** (33)

- #14380 fix(wms): preserve stock counts, serial identity and sales order reservations (14378) — by haxiorz · merged 2026-12-27 · Must test
- #12760 fix(wms): refresh the putaway queue on organization switch (12727) — by open-mercato-maintenance · merged 2026-12-16 · Spot check
- #12771 fix(wms): harden organization/permission scoping, location integrity guards, and stock KPI accuracy — by pkarw · merged 2026-12-16 · Spot check
- #13009 fix(wms): preserve cycle count replay identity and support serial-tracked counts (11344, 11339) — by pkarw · merged 2026-12-17 · Must test
- #13011 fix(wms): bundle WMS reservation lifecycle, product profile fallback, tracking enforcement, and cycle count fixes — by pkarw · merged 2026-12-17 · Must test
- #13059 fix(wms): make ASN receiving retries and putaway safer — by pkarw · merged 2026-12-18 · Must test
- #13188 fix(wms): bind cycle count performedBy to the authenticated actor — by pat-lewczuk · merged 2026-12-22 · Spot check
- #13488 fix(wms): refuse new reservations at inactive warehouses (13364) — by open-mercato-maintenance · merged 2026-12-21 · CI + smoke only
- #13554 fix(availability): answer a deleted catalog variant with a shortfall line at the stock gate (13305) — by adeptofvoltron · merged 2026-12-22 · CI + smoke only
- #14010 fix(wms): align putaway start and complete RBAC for leads and operators (10082) — by pkarw · merged 2026-12-22 · Must test
- #14058 fix(wms): stamp authenticated actors on inventory writes (13187) — by pkarw · merged 2026-12-23 · CI + smoke only
- #14322 fix(wms): push operational dashboard KPI and expiry aggregations to SQL (14319) — by kmrosiek · merged 2026-12-26 · CI + smoke only
- #12585 feat(wms): count only reservable stock in availability and add AvailabilityQuery.warehouseIds — by adeptofvoltron · merged 2026-12-15 · CI + smoke only
- #13013 fix(wms): improve stock availability, inventory visibility, and profile validation — by pkarw · merged 2026-12-17 · Must test
- #13626 fix(wms): pass input scope in ASN create captureAfter (13617) — by kmrosiek · merged 2026-12-21 · CI + smoke only
- #13716 fix(wms): short-circuit catalog inventory enrichers when scope has no WMS data (13709) — by kmrosiek · merged 2026-12-22 · Covered by automatic QA
- #14132 fix(wms): enforce target-organization permissions across WMS commands (13929) — by pkarw · merged 2026-12-23 · CI + smoke only
- #14229 feat(wms): add deterministic WMS performance fixture seeder — by kmrosiek · merged 2026-12-29 · Must test
- #14321 fix(wms): add missing partial composite indexes on movements, balances, lots, and reservations (14320) — by kmrosiek · merged 2026-12-26 · CI + smoke only
- #14329 fix(wms): share warehouse row locks on stock writes and enforce canonical balance lock order (14326) — by kmrosiek · merged 2026-12-26 · Covered by automatic QA
- #13117 fix(wms): display allocated reservations with scoped state (9759) — by pkarw · merged 2026-12-18 · Must test
- #10635 fix(wms): send the lot ID when reserving stock from a selected lot (10091) — by pgaluszk · merged 2026-12-20 · Spot check
- #14318 fix(wms): batch label lookups in putaway queue, ASN detail, and ASN list pages (14317) — by kmrosiek · merged 2026-12-26 · Covered by automatic QA
- #12647 fix(wms): validate planned ASN staging locations — by pkarw · merged 2026-12-15 · Spot check
- #13074 fix(wms): stop reserving stock from archived locations (12960) — by ahksammich · merged 2026-12-18 · Must test
- #13358 fix(wms): run large inventory imports in a worker (11211) — by pkarw · merged 2026-12-19 · Must test
- #13858 fix(wms): reserve the lot whose number is typed in the Reserve dialog (12676) — by pkarw · merged 2026-12-22 · Must test
- #14454 fix(wms): refresh WMS location and lot detail pages after Adjust inventory — by pkarw · merged 2026-12-27 · Spot check
- #9755 fix(wms): explain a missing Dock or Staging location when receiving ASN lines (9746) — by rafaldev4you · merged 2026-12-17 · Spot check
- #9761 fix(wms): keep the putaway queue table scrolling inside its card (9757) — by rafaldev4you · merged 2026-12-17 · Must test
- #9770 fix(wms): clear Create ASN field errors when the field changes (9748) — by rafaldev4you · merged 2026-12-17 · Spot check
- #9771 fix(wms): unify Polish location types, descriptions and putaway naming (9756) — by rafaldev4you · merged 2026-12-17 · Spot check
- #12576 fix(wms): keep ASN detail labels when one lookup is forbidden (11553) — by kmrosiek · merged 2026-12-14 · Must test

**finance_previews** (1)

- #14396 fix(finance): preserve posted amounts, payment settlement and warehouse reservations (14395) — by haxiorz · merged 2026-12-27 · Must test

**docker-compose.fullapp.dev.yml** (2)

- #14415 fix(automation): isolate organization data and preserve workflow and delivery state (14401) — by haxiorz · merged 2026-12-27 · Must test
- #14573 fix(deploy): require explicit PLATFORMPORTALBASEURL and PLATFORMPRIMARYHOST in full-app Compose files (13972) — by pkarw · merged 2026-12-27 · Must test

**warranty_claims** (11)

- #8661 fix(warrantyclaims): arbitrate action writes atomically — by haxiorz · merged 2026-12-16 · Must test
- #13291 fix(warrantyclaims): unify coverage decisions across triage and adjudication (11113) — by pkarw · merged 2026-12-19 · Must test
- #13646 fix(warrantyclaims): accept locale decimal comma in auto-approve limit (9430) — by pkarw · merged 2026-12-21 · Must test
- #13722 fix(warrantyclaims): reconcile return tracking across case, spacing, ambiguity, and late awaitingreturn (7405) — by pkarw · merged 2026-12-22 · Must test
- #13746 fix(warrantyclaims): add durable return-label reservation and idempotency (8725) — by pkarw · merged 2026-12-22 · Must test
- #13800 fix(warrantyclaims): serialize claim decisions and correct credits, recovery, SLA and portal results (13798) — by haxiorz · merged 2026-12-22 · Must test
- #13582 fix(warrantyclaims): discard stale body updatedAt on claim action redo (8013) — by pkarw · merged 2026-12-22 · CI + smoke only
- #13153 fix(warrantyclaims): stabilize portal claims pagination (9410) — by pkarw · merged 2026-12-18 · CI + smoke only
- #13069 fix(warrantyclaims): end the portal tracker for rejected and cancelled claims — by pkarw · merged 2026-12-18 · Must test
- #12753 fix(warrantyclaims): clarify deleted claim undo recovery (8156) — by open-mercato-maintenance · merged 2026-12-16 · CI + smoke only
- #14137 fix(warrantyclaims): mark final claim stage as completed in ClaimStageProgress — by kmrosiek · merged 2026-12-23 · Covered by automatic QA

**attachments** (18)

- #8975 fix(attachments): authorize protected document owners before generic uploads — by adeptofvoltron · merged 2026-12-18 · Must test
- #12768 fix(attachments): cap transfers at 100 attachment IDs — by pkarw · merged 2026-12-16 · Must test
- #12972 fix(security): remediate five follow-up security findings from 12644 — by pkarw · merged 2026-12-18 · CI + smoke only
- #12996 fix(attachments): recheck upload owner access at commit — by pkarw · merged 2026-12-18 · Must test
- #14042 fix(attachments): bound PDF layout text extraction (13217) — by pkarw · merged 2026-12-23 · CI + smoke only
- #14087 fix(attachments): bound image requests and thumbnail cache (13178) — by pkarw · merged 2026-12-23 · CI + smoke only
- #14171 fix(attachments): bound PDF inflated stream size before extraction (13910) — by pkarw · merged 2026-12-24 · CI + smoke only
- #13210 fix(attachments): renew quota reservation lease when an upload reaches stored — by pat-lewczuk · merged 2026-12-22 · CI + smoke only
- #13666 refactor(encryption): wire decryptEncryptedFields into generic callers (5845) — by pkarw · merged 2026-12-22 · CI + smoke only
- #14246 fix(attachments): refuse reserved system partitions on generic and S3 storage routes (13882) — by pkarw · merged 2026-12-24 · CI + smoke only
- #13608 fix(attachments): omit thumbnailUrl for non-image files (13599) — by kmrosiek · merged 2026-12-21 · Spot check
- #14131 refactor(search): remove deprecated badge field from search and vector presenters — by kmrosiek · merged 2026-12-23 · Must test
- #14746 fix(attachments): record audit and access logs for attachment lifecycle — by pkarw · merged 2026-12-29 · CI + smoke only
- #13179 fix(attachments): cap cached thumbnail sizes per attachment — by pat-lewczuk · merged 2026-12-22 · Covered by automatic QA
- #13219 fix(attachments): bound the PDF text layer read in OCR preparation — by pat-lewczuk · merged 2026-12-22 · Covered by automatic QA
- #13414 fix(attachments): complete PDF text streams before cleanup (13218) — by open-mercato-maintenance · merged 2026-12-20 · CI + smoke only
- #13221 fix(attachments): keep the PDF OCR render canvas within its pixel budget — by pat-lewczuk · merged 2026-12-22 · Covered by automatic QA
- #13607 fix(attachments): localize empty state in attachment assignments editor (13595) — by kmrosiek · merged 2026-12-22 · Covered by automatic QA

**ai_assistant** (31)

- #9011 fix(ai-assistant): backfill encryption maps for existing tenants — by open-mercato-maintenance · merged 2026-12-16 · Must test
- #11942 fix(security): patch open dependency advisories and enforce attachment parent-entity authorization — by pkarw · merged 2026-12-15 · Must test
- #12605 fix(ai-assistant): audit MCP transport-level authentication failures (12601) — by kmrosiek · merged 2026-12-14 · CI + smoke only
- #12642 fix(security): tighten external runtime and workflow handling (12533) — by open-mercato-maintenance · merged 2026-12-15 · CI + smoke only
- #12680 fix(agentorchestrator): propagate AbortSignal and add 1-turn structured-output repair retry — by kmrosiek · merged 2026-12-15 · Must test
- #12773 fix(core,ai,comms): group 13 communications, AI assistant, workflows, and platform bug fixes — by pkarw · merged 2026-12-17 · Must test
- #13277 fix(cart,scheduler,search,create-app): resolve 5 Haxiorz issues (11099, 11109, 8136, 9736, 8145) — by pkarw · merged 2026-12-19 · Must test
- #13446 fix(search): use the authorized organization read scope (11048) — by open-mercato-maintenance · merged 2026-12-20 · Must test
- #13581 fix(ai-assistant): re-authenticate MCP dev server requests per request (2670) — by pkarw · merged 2026-12-21 · CI + smoke only
- #13677 fix(aiassistant): restrict run traces to conversation members and chunk participant lookups (8920) — by pkarw · merged 2026-12-22 · CI + smoke only
- #13732 fix(ai-assistant): add audit-verified reconciliation for stale executing actions (5807) — by pkarw · merged 2026-12-22 · Must test
- #14064 fix(ai-assistant): sanitize unexpected API errors (13197) — by pkarw · merged 2026-12-23 · CI + smoke only
- #14353 fix(ai-assistant): audit inactive-tenant MCP auth rejections and rate-limit DB writes — by kmrosiek · merged 2026-12-28 · Must test
- #14760 fix(aiassistant): enforce tenant-wide write access on settings, allowlist, and agent overrides (14754) — by pkarw · merged 2026-12-29 · CI + smoke only
- #11242 fix(api): sanitize unexpected server errors (11206) — by open-mercato-maintenance · merged 2026-12-15 · Must test
- #12723 fix(ai-assistant): report safe approval preview refusals (12698) — by open-mercato-maintenance · merged 2026-12-16 · CI + smoke only
- #12973 fix(ai-assistant): isolate MCP tool loader errors per module and allow app-module tools — by kmrosiek · merged 2026-12-17 · Must test
- #13183 fix(aiassistant): scope conversation share/unshare SSE events to the users involved — by pat-lewczuk · merged 2026-12-22 · Covered by automatic QA
- #13201 fix(qa): resolve five QA bugs across forms, design system, entities, work inbox, and AI chat (13182, 12225, 9306, 7891, 7775) — by pkarw · merged 2026-12-19 · Must test
- #13275 fix(qa): fix notification undo-dismiss race, AI already-executed card, bulk-delete undo, and catalog extensibility (7556, 7774, 7010, 11562, 11669) — by pkarw · merged 2026-12-19 · Must test
- #13333 fix(ai-assistant): handle lost cancel races with 409 and show lost-claim message (8875) — by pkarw · merged 2026-12-19 · Spot check
- #14184 fix(aiassistant): rank confirm-required stricter than destructive-confirm-required and default unmarked mutations to destructive (13893) — by pkarw · merged 2026-12-24 · Must test
- #14243 fix(aiassistant): enforce Code Mode sandbox output limits and per-user/tenant slots (13896) — by pkarw · merged 2026-12-24 · Must test
- #14412 fix(sso): revoke session-bound API keys on SCIM deactivation — by pkarw · merged 2026-12-27 · Must test
- #14716 feat(agentorchestrator): add UI-defined agent definitions model, compiler, and scoped OSS seams — by kmrosiek · merged 2026-12-29 · Must test
- #14486 fix(aiassistant): enforce allowed organizations when loading attachments for org-less callers (13997) — by pkarw · merged 2026-12-27 · CI + smoke only
- #13198 fix(aiassistant): stop returning raw error messages from conversation routes — by pat-lewczuk · merged 2026-12-22 · CI + smoke only
- #13281 fix(ai-assistant): moderate client-supplied chat history before model dispatch (7602) — by haxiorz · merged 2026-12-19 · Must test
- #13762 fix(ai): reject dot-segment deep-link conversation ids (13570) — by pkarw · merged 2026-12-22 · Spot check
- #14886 fix(ai-assistant): pass split agent/tenant overrides in resolveAgentTargetModelMetadata — by kmrosiek · merged 2026-12-29 · CI + smoke only
- #12627 fix(ai-assistant): close the dev MCP server on shutdown (12559) — by open-mercato-maintenance · merged 2026-12-15 · Covered by automatic QA

**phone_calls** (2)

- #9524 fix(webhooks): scope transcript and promotion code exhaustion events — by haxiorz · merged 2026-12-17 · Must test
- #14196 fix(search): guard searchtokens against excluded fields, JSON keys, and decimal strings — by kmrosiek · merged 2026-12-26 · Covered by automatic QA

**catalog** (34)

- #10127 fix(documents): verify linked records in the document organization (7780) — by open-mercato-maintenance · merged 2026-12-15 · CI + smoke only
- #11266 fix(pricing): surface provider resolution failures (11101) — by open-mercato-maintenance · merged 2026-12-15 · Must test
- #12898 fix(crud): roll back rejected Catalog and Staff writes (12857) — by open-mercato-maintenance · merged 2026-12-17 · Covered by automatic QA
- #13021 fix(commerce): harden sales credit-memo locks, canceled quote conversion, catalog UoM guard, currency code changes, and customer tag nulls — by pkarw · merged 2026-12-18 · Must test
- #13346 fix(catalog): keep public Omnibus promotion price when bulk or customer rules exist — by pkarw · merged 2026-12-20 · Must test
- #13598 fix(catalog): apply AI product price patches through price commands — by pkarw · merged 2026-12-21 · Must test
- #13712 fix(catalog): split product/variant price lookups to avoid full table seq scan (13707) — by kmrosiek · merged 2026-12-23 · CI + smoke only
- #13715 fix(catalog): add partial composite index on catalogproductvariantprices(offerid, organizationid, tenantid) (13706) — by kmrosiek · merged 2026-12-22 · CI + smoke only
- #13723 fix(catalog): scope bulk delete to the full allowed organization set (7927) — by pkarw · merged 2026-12-22 · Must test
- #13736 fix(catalog): push accent-insensitive trigram product search into QueryEngine (13726) — by kmrosiek · merged 2026-12-26 · CI + smoke only
- #14102 fix(catalog): protect stocked products and variants during creation undo (12069) — by pkarw · merged 2026-12-23 · CI + smoke only
- #14364 fix(catalog): pass target organizationId to recordAccess.canRead in catalog read routes (14356) — by kmrosiek · merged 2026-12-28 · Must test
- #13018 fix(catalog): keep fields edited after undo when redoing a product update (11910) — by pkarw · merged 2026-12-18 · CI + smoke only
- #13409 fix(catalog): accept common SKU formats (/, +, , spaces), reject only control characters (11343) — by adeptofvoltron · merged 2026-12-20 · Spot check
- #13468 feat(catalog): add deterministic seed-perf CLI for performance datasets — by kmrosiek · merged 2026-12-23 · CI + smoke only
- #13694 fix(catalog): localize variant price input display and placeholders — by pkarw · merged 2026-12-22 · Spot check
- #13719 fix(catalog): preserve service category without category view permission — by pkarw · merged 2026-12-22 · Must test
- #13734 perf(catalog): make nullable price history offer and channel indexes partial (13731) — by kmrosiek · merged 2026-12-23 · CI + smoke only
- #14113 fix(catalog): prevent option schema slug ReDoS and bound legacy metadata — by pkarw · merged 2026-12-23 · Must test
- #14245 fix(catalog): scope deleted offer translation cleanup to tenant and organization (14236) — by pkarw · merged 2026-12-24 · CI + smoke only
- #14360 fix(catalog): add additive partial composite sort and filter indexes (14358) — by kmrosiek · merged 2026-12-28 · CI + smoke only
- #14023 fix(catalog): reject invisible SKU formatting (13419) — by pkarw · merged 2026-12-22 · Must test
- #14394 refactor(catalog): migrate perfSeed onto shared perfSeed kit — by kmrosiek · merged 2026-12-28 · Must test
- #14490 fix(catalog): prevent product saves from overwriting shared option templates (13983) — by pkarw · merged 2026-12-27 · Spot check
- #13733 fix(catalog): replace unbounded tag/category/channel prequeries with QueryEngine SQL joins (13725) — by kmrosiek · merged 2026-12-22 · CI + smoke only
- #12810 fix(catalog): translate the default sales unit conversion error — by radoslawbilke · merged 2026-12-17 · Covered by automatic QA
- #12988 fix(catalog): load variant form when price kinds are empty (4908) — by pkarw · merged 2026-12-18 · Spot check
- #13249 fix(qa): resolve reported UI regressions across supported releases — by pkarw · merged 2026-12-19 · Spot check
- #13620 fix(catalog): stabilize tag list pagination — by pkarw · merged 2026-12-22 · CI + smoke only
- #14054 fix(catalog): clear a category description from the edit form (10461) — by pkarw · merged 2026-12-23 · Spot check
- #13386 fix(catalog): use inline zod validation for canonical URL (3485) — by pkarw · merged 2026-12-19 · Spot check
- #11281 fix(catalog): validate and localize service default prices (11219, 11221) — by open-mercato-maintenance · merged 2026-12-15 · Spot check
- #13369 fix(catalog): align service form labels with standard fields (11224) — by pkarw · merged 2026-12-19 · Spot check
- #13403 fix(catalog): show the server's delete error in the product page variant list (12071) — by adeptofvoltron · merged 2026-12-20 · Spot check

**apps** (66)

- #10487 fix(app): send Strict-Transport-Security and Permissions-Policy in production (10174) — by open-mercato-maintenance · merged 2026-12-15 · Must test
- #10541 feat(security): add staff sign-in activity and new-device alerts — by pkarw · merged 2026-12-15 · Must test
- #12518 feat(queryindex): allow operators to exclude entity types — by open-mercato-maintenance · merged 2026-12-14 · Must test
- #12558 fix(ui): resolve 15 shared form, filter, table, and CRM list issues (UI-01..UI-15) — by pkarw · merged 2026-12-15 · Must test
- #12644 fix(security): remediate all 32 canonical security findings across core, enterprise, checkout, events, and CLI — by pkarw · merged 2026-12-16 · Must test
- #12695 fix(core): group 15 access-control, scoping, and data-integrity bug fixes — by pkarw · merged 2026-12-15 · Must test
- #12769 fix(security): resolve open security advisories, Dependabot, and CodeQL alerts — by pkarw · merged 2026-12-16 · Must test
- #12784 fix(security): group 13 approved backward-compatibility security hardening fixes — by pkarw · merged 2026-12-17 · Must test
- #12785 fix(cache): seal tenant records before persistent writes (10179) — by open-mercato-maintenance · merged 2026-12-16 · Must test
- #12793 fix(ui): consolidate 15 DataTable, CrudForm, CSP, accessibility, and frontend i18n fixes — by pkarw · merged 2026-12-16 · Must test
- #12983 fix(platform,ui): bundle 8 privacy, email diagnostics, mutation-guard, workflow, content, and UI fixes — by pkarw · merged 2026-12-18 · Must test
- #13014 fix(auth): support bounded inventoried password verification — by open-mercato-maintenance · merged 2026-12-21 · Must test
- #13016 fix(setup): require production encryption keys and preserve OpenAPI schemas — by pkarw · merged 2026-12-18 · Must test
- #13028 fix(portal): enforce organization slug ownership and tenant portal access — by pkarw · merged 2026-12-18 · Must test
- #13196 fix(security): rate limit sudo step-up verification per principal — by pat-lewczuk · merged 2026-12-22 · CI + smoke only
- #13561 feat(dashboards): add saved views, shared filters, custom metrics and a daily Brief — by haxiorz · merged 2026-12-22 · Must test
- #13652 fix(cli): generate static module instrumentation hooks for serverless NFT tracing (13640) — by kmrosiek · merged 2026-12-22 · Must test
- #14049 fix(security): harden session cookies and patch vulnerable dependencies — by pkarw · merged 2026-12-23 · Must test
- #14068 fix(integrations): scope environment presets away from self-service tenants (13871) — by pkarw · merged 2026-12-23 · Must test
- #14122 feat(onboarding): screen self-service signup jurisdictions — by pkarw · merged 2026-12-24 · Must test
- #14472 fix(workflows): harden duplicate-delivery races and unify workflow-activities concurrency — by kmrosiek · merged 2026-12-28 · Must test
- #9453 feat(configs): add tenant date settings and personal time zones — by pkarw · merged 2026-12-16 · Must test
- #9732 fix(api): explain customer links and localize organization recovery — by open-mercato-maintenance · merged 2026-12-15 · CI + smoke only
- #11226 fix(ui): localize the Markdown editor toolbar (9265) — by haxiorz · merged 2026-12-14 · Must test
- #11841 feat(ui): allow typing a time in TimePicker — by marcinwadon · merged 2026-12-17 · Must test
- #12529 feat(backups): multi-destination backups and per-destination scheduling (11993) — by pkarw · merged 2026-12-15 · Must test
- #12643 feat(gdpr): implement deployment and data governance specs from 11961 — by pkarw · merged 2026-12-17 · Must test
- #12656 feat(customers): support multiple company tax and registration identifiers (7700) — by haxiorz · merged 2026-12-17 · Must test
- #12696 fix(core): preserve response headers and scope selections, improve WMS validation — by pkarw · merged 2026-12-15 · Must test
- #12701 refactor(api): consolidate HTTP duration recording in dispatcher (12700) — by kmrosiek · merged 2026-12-16 · CI + smoke only
- #12765 fix(ui): reload page data on organization switch and guard unsaved work — by kmrosiek · merged 2026-12-16 · Must test
- #12997 feat(customers): consolidate tenant deal status vocabulary — by pkarw · merged 2026-12-18 · Must test
- #13025 feat(communicationchannels): report system email delivery status from provider webhooks — by kamyyylo · merged 2026-12-28 · Must test
- #13165 feat(customergroups): notify approvers and e-mail buyers about purchase approvals — by adeptofvoltron · merged 2026-12-18 · Must test
- #13167 fix: resolve five QA regressions in exports, filters, processes, pricing, and queues — by pkarw · merged 2026-12-19 · Must test
- #13256 fix(ui,search,catalog,customers): resolve five reported UI and widget recovery issues (12392, 12049, 10440, 11089, 11112) — by pkarw · merged 2026-12-19 · Must test
- #13283 refactor(api): ship dispatcher fixes to standalone apps through core upgrades (11208) — by haxiorz · merged 2026-12-19 · Must test
- #13297 fix(app): apply a public frontend page's generateMetadata in the catch-all (12484) — by pgaluszk · merged 2026-12-21 · Must test
- #13580 fix(ui): keep overflow tags and show limit feedback in TagInput (9554) — by pkarw · merged 2026-12-22 · Must test
- #13693 feat(documents): start live collaboration with standalone apps and retry after outages (13685) — by haxiorz · merged 2026-12-22 · Must test
- #13846 fix(staff): re-sync tenant header and preserve saved flash after tenant-change warning (7995) — by pkarw · merged 2026-12-22 · Spot check
- #14011 feat(messages): multiple recipients, send separately and scheduled send — by pkarw · merged 2026-12-23 · Must test
- #14081 feat(perspectives): clarify and persist set-as-default behavior for saved table views — by pkarw · merged 2026-12-23 · Must test
- #14089 feat(webhooks): make inbound rate limits configurable (10973) — by pkarw · merged 2026-12-23 · Must test
- #14133 feat(ui): keep view-only form data readable with opt-in readable mode (11227) — by pkarw · merged 2026-12-24 · Must test
- #14211 feat(ai-assistant): per-tool MCP mutation modes and policies UI — by kmrosiek · merged 2026-12-28 · Must test
- #14223 fix(ui): explain reversed advanced date-filter ranges (8275) — by pkarw · merged 2026-12-26 · Must test
- #14231 feat(ratelimit): add OSS rate-limit telemetry observer seam (Phase 1) — by kmrosiek · merged 2026-12-26 · Must test
- #14232 fix(apidocs): cache OpenAPI and Markdown docs and add rate limiting (13914) — by pkarw · merged 2026-12-24 · Spot check
- #14309 feat(apm): add Enterprise APM rate-limit overruns & attack visibility (Phases 2-3) — by kmrosiek · merged 2026-12-28 · Must test
- #14332 feat(queryindex): add default query-index exclusions with additive env and -entity opt-out (14330) — by kmrosiek · merged 2026-12-28 · Must test
- #14336 fix(search): honor OMSEARCHENABLED=false across token strategy, indexer, user search, and notilike (14334) — by kmrosiek · merged 2026-12-28 · Must test
- #14352 feat(auditlogs): add OSS actionlogs installation retention and Enterprise opt-off — by kmrosiek · merged 2026-12-28 · Must test
- #14405 fix(fulltext-meilisearch): decouple Meilisearch task-wait timeout from HTTP request timeout (14398) — by kmrosiek · merged 2026-12-28 · Must test
- #14752 feat(agentorchestrator): add native agent input attachments (files) — by kmrosiek · merged 2026-12-29 · Must test
- #14366 feat(docker): add optional no-meilisearch compose overlay and deployment sizing guide (14365) — by kmrosiek · merged 2026-12-28 · Must test
- #14417 fix(attachments): enforce octet-stream and sandbox CSP on storage-provider reads (13959) — by pkarw · merged 2026-12-27 · CI + smoke only
- #12770 fix(deps): consolidate firebase-admin, semver security bumps, and ui/shared runtime deps (11791) — by pkarw · merged 2026-12-16 · Must test
- #14120 fix(ui): clear organization switcher loading after stale responses (12927) — by pkarw · merged 2026-12-24 · Spot check
- #12664 fix(auth): eliminate /login blur-3xl raster cost and render demo notice in SSR (12663) — by kmrosiek · merged 2026-12-15 · Must test
- #13155 feat(ai-assistant): add Cheaper Inference as an OpenAI-compatible provider preset — by pkarw · merged 2026-12-18 · Must test
- #12818 chore(release): open 0.12.0 on main — by open-mercato-assistant · merged 2026-12-16 · CI + smoke only
- #12762 fix(build): keep the Next.js dev-server output out of the mercatobuild Turbo cache (12750) — by adeptofvoltron · merged 2026-12-16 · CI + smoke only
- #11648 docs: spotlight the CRM Kanban, role permissions, and automatic approvals — by stan-swicz · merged 2026-12-15 · Must test
- #13520 docs(communicationchannels): clarify Progress for history imports (13508) — by pkarw · merged 2026-12-21 · CI + smoke only
- #13856 docs(storage-s3): document signed-upload proxy URLs (4837) — by pkarw · merged 2026-12-22 · CI + smoke only

**customer_accounts** (22)

- #10581 fix(customeraccounts): handle portal session issuance contention (8629) — by open-mercato-maintenance · merged 2026-12-16 · Must test
- #12747 fix(customeraccounts): use selected organization for customer user creation (12736) — by kmrosiek · merged 2026-12-16 · Must test
- #13038 fix(customeraccounts): preserve portal passwords on email confirmation — by open-mercato-maintenance · merged 2026-12-17 · Must test
- #13192 fix(customeraccounts): rate limit portal login before tenant resolution — by pat-lewczuk · merged 2026-12-22 · Must test
- #13202 fix(customeraccounts): revoke the JWT's session on portal logout — by pat-lewczuk · merged 2026-12-22 · Must test
- #13412 fix(portal): report the password outcome after email verification (13388) — by open-mercato-maintenance · merged 2026-12-21 · Must test
- #13583 fix(customeraccounts): require HMAC origin proof before domain activation (8977) — by pkarw · merged 2026-12-26 · Must test
- #13788 fix(customeraccounts): open customer users from the selected organization (5577) — by pkarw · merged 2026-12-22 · Must test
- #14036 fix(customeraccounts): retry user deletion cleanup (13309) — by pkarw · merged 2026-12-23 · Must test
- #14625 fix(customeraccounts): scope admin users-invite and demo-accounts to authorized organization (14620) — by pkarw · merged 2026-12-28 · Must test
- #14712 fix(customeraccounts): re-verify password session proof under row lock on portal login (14644) — by pkarw · merged 2026-12-29 · Must test
- #12964 feat(customeraccounts): list module-declared portal features in the role editor — by wojciechsoczynskithey · merged 2026-12-21 · Must test
- #13279 fix(customeraccounts): guard and audit portal user and role admin writes (11201) — by haxiorz · merged 2026-12-19 · Must test
- #13621 fix(customeraccounts): initialize and fall back portal user optimistic-lock version (13618) — by kmrosiek · merged 2026-12-21 · Must test
- #14152 fix(customeraccounts): reindex and purge search entries on role mutations (14147) — by kmrosiek · merged 2026-12-23 · Must test
- #14419 fix(customeraccounts): enforce caller privilege ceiling on portal user delete and role updates (13952) — by pkarw · merged 2026-12-27 · Must test
- #14421 fix(customeraccounts): reset failed-login counter after lockout expiry and admin unlock (13956) — by pkarw · merged 2026-12-27 · Must test
- #13622 fix(customeraccounts): gate portal user CRM name lookups on view features (13619) — by kmrosiek · merged 2026-12-21 · Must test
- #14244 fix(customeraccounts): localize custom domain limit error in mutation guards (14237) — by pkarw · merged 2026-12-24 · Must test
- #13557 fix(customeraccounts): report portal feature catalog errors through client telemetry — by pkarw · merged 2026-12-21 · Must test
- #14149 fix(customeraccounts): use underscored backend routes in search URLs (14146) — by kmrosiek · merged 2026-12-23 · Must test
- #12634 fix(customeraccounts): make selected create-user roles clear (12419) — by open-mercato-maintenance · merged 2026-12-15 · Must test

**sync_shopify** (1)

- #11431 fix(sync-shopify): mask legacy access tokens (8892) — by open-mercato-maintenance · merged 2026-12-15 · CI + smoke only

**workflows** (17)

- #11567 fix(workflows): refuse task completion after a role-only reassignment — by pcbeingused33 · merged 2026-12-20 · CI + smoke only
- #12472 fix(workflows): refuse CALLAPI triggers without a grant (12441) — by open-mercato-maintenance · merged 2026-12-15 · CI + smoke only
- #13855 fix(workflows): wait for transition commit before resuming async activities (8693) — by pkarw · merged 2026-12-22 · CI + smoke only
- #14031 fix(workflows): report declined branch signals as conflicts (13222) — by pkarw · merged 2026-12-22 · CI + smoke only
- #14298 fix(workflows): refuse unattended CALLAPI author-role fallback (13891) — by pkarw · merged 2026-12-25 · Must test
- #12610 fix(workflows): align code-defined workflow types and builder with engine (12600) — by kmrosiek · merged 2026-12-14 · Spot check
- #12993 feat(workflows): support absolute user-task deadlines from context (7181) — by pkarw · merged 2026-12-18 · Must test
- #13633 feat(workflows): live step events, step sub-status and run-log messages — by pat-lewczuk · merged 2026-12-29 · Must test
- #14178 fix(workflows): guard CALLAPI endpoint interpolation against path traversal (13908) — by pkarw · merged 2026-12-24 · Must test
- #14220 fix(workflows): prevent forged sub-workflow parent labels from resuming parent runs (13906) — by pkarw · merged 2026-12-24 · CI + smoke only
- #14506 fix(workflows): enforce event trigger maxConcurrentInstances under concurrency (13994) — by pkarw · merged 2026-12-29 · CI + smoke only
- #14519 fix(workflows): prevent parallel retries from reopening a run twice (13993) — by pkarw · merged 2026-12-27 · CI + smoke only
- #12636 fix(workflows): keep trigger condition values typed in the visual editor (11107) — by ahksammich · merged 2026-12-15 · Must test
- #13460 fix(workflows): return 409 when no parallel branch awaits signal (13459) — by kmrosiek · merged 2026-12-21 · CI + smoke only
- #13648 fix(workflows): guard inline WAIT activities against DB idle-in-transaction timeout (7929) — by pkarw · merged 2026-12-22 · CI + smoke only
- #12821 fix(workflows): keep "Review the steps" tour popover inside the viewport — by kmrosiek · merged 2026-12-16 · Covered by automatic QA
- #13692 feat(workflows): label Work Inbox detail link "Open to complete" — by pkarw · merged 2026-12-22 · Spot check

**directory** (3)

- #11620 fix(ai-assistant): scope API-backed reads by organization — by open-mercato-maintenance · merged 2026-12-15 · Must test
- #13701 fix(directory,shared): extract scoped ?ids= tenant helper (2826) — by pkarw · merged 2026-12-22 · CI + smoke only
- #14327 fix(directory): rethrow transient DB errors in resolveOrganizationScope (14325) — by kmrosiek · merged 2026-12-26 · CI + smoke only

**tooling / docs** (128)

- #11621 test(staff): cover report money-field aliases in list sorts and filters (11495) — by open-mercato-maintenance · merged 2026-12-15 · CI + smoke only
- #13567 fix(ci): restore automatic backports for merged fork contributions — by open-mercato-maintenance · merged 2026-12-21 · Must test
- #14572 ci(release): publish to npm via trusted publishing only — by patzick · merged 2026-12-27 · Must test
- #14599 ci: scope workflow secrets to environments and tokens to jobs — by patzick · merged 2026-12-27 · Must test
- #14609 ci(security): run environment jobs only from their allowed refs — by patzick · merged 2026-12-28 · CI + smoke only
- #14611 fix(ci): keep preview credentials out of public workflow runs — by patzick · merged 2026-12-27 · Must test
- #14761 ci: load workflow credentials from 1Password and remove Dokploy — by patzick · merged 2026-12-29 · Must test
- #13516 fix(ci): pin non-publishing GitHub Actions to commits (13203) — by open-mercato-maintenance · merged 2026-12-21 · CI + smoke only
- #7050 docs(github): add Marynat, tvylormvde, KamilNahotko to The Good Code certified partners — by janzaremski · merged 2026-12-16 · Must test
- #13071 fix(governance): restore valid CODEOWNERS team mappings (5123) — by open-mercato-maintenance · merged 2026-12-18 · CI + smoke only
- #13166 fix(ci): run full suites when base scope configuration is invalid — by pkarw · merged 2026-12-19 · Covered by automatic QA
- #11041 fix(wms): stop counting staging and dock stock as sellable in availability (11040) — by ahksammich · merged 2026-12-15 · CI + smoke only
- #12992 docs(enterprise): reconcile deployment access design and prototype — by pkarw · merged 2026-12-17 · Spot check
- #12953 ci(backport): open every backport, including conflicts, as a ready PR — by patzick · merged 2026-12-17 · CI + smoke only
- #13137 chore(governance): remove auth and customeraccounts from CODEOWNERS — by kmrosiek · merged 2026-12-21 · CI + smoke only
- #14499 fix(messages, communicationchannels): verify former assignees cannot globally delete shared-inbox mail (13992) — by pkarw · merged 2026-12-29 · CI + smoke only
- #11769 docs(specs): KMS readiness check before selecting a KMS driver — by kmrosiek · merged 2026-12-15 · CI + smoke only
- #12457 docs(specs): define webhook source replay windows — by open-mercato-maintenance · merged 2026-12-15 · CI + smoke only
- #12625 fix(databaseusage): retry authentication throttles in API-key coverage — by open-mercato-maintenance · merged 2026-12-15 · CI + smoke only
- #12776 fix(ci): unblock main lint and customers test shard — by patzick · merged 2026-12-16 · CI + smoke only
- #12845 test: fix main ephemeral-integration failures (TC-CAL-12726, TC-RLS live runtime) — by patzick · merged 2026-12-16 · CI + smoke only
- #12916 test(customers): expect preserved Agenda view on calendar org switch in TC-CAL-12726 — by kmrosiek · merged 2026-12-16 · CI + smoke only
- #12917 test(ci): fix TC-CAL-12726 org-switch assertion and DemoFeedbackWidget fixture timeout — by kmrosiek · merged 2026-12-16 · CI + smoke only
- #12920 fix(ci): run documents-multi-instance on blacksmith and gate post-checkout steps — by kmrosiek · merged 2026-12-17 · CI + smoke only
- #13035 test(sales): expect retirecreationkey command in registration test — by patzick · merged 2026-12-17 · CI + smoke only
- #13047 test(payment-gateways): assert stored capture reconciliation — by pkarw · merged 2026-12-18 · CI + smoke only
- #13048 docs(gdpr): classify storefront UI in the outbound inventory — by pkarw · merged 2026-12-18 · CI + smoke only
- #13418 test(search): fix TC-SEARCH-10441 no-access expectation for messages list — by patzick · merged 2026-12-20 · CI + smoke only
- #13484 fix(tests): repair currency integration fixtures — by open-mercato-maintenance · merged 2026-12-20 · CI + smoke only
- #13553 test(ai-assistant): align search fixtures with scoped authorization — by pkarw · merged 2026-12-21 · CI + smoke only
- #13565 test(cli): remove duplicate telemetry fixture exports — by pkarw · merged 2026-12-21 · CI + smoke only
- #13625 test(auth): stabilize TC-AUTH-046 actor-switch navigation — by pkarw · merged 2026-12-22 · CI + smoke only
- #14121 docs(specs): specify bulk session revocation — by pkarw · merged 2026-12-23 · CI + smoke only
- #14123 docs(specs): propose self-service jurisdiction screening — by pkarw · merged 2026-12-23 · CI + smoke only
- #14124 fix(ci): update stale test mocks for pdfRenderScale and instrumentation-password-schedule — by kmrosiek · merged 2026-12-23 · CI + smoke only
- #14174 fix(ci): restore preset and dictionary test coverage — by haxiorz · merged 2026-12-23 · CI + smoke only
- #14183 test(channel-discord): seed received messages as non-drafts — by haxiorz · merged 2026-12-23 · CI + smoke only
- #6015 docs(specs): posting rules engine — cost reclassification engine, account 490 — by mikoajp · merged 2026-12-16 · CI + smoke only
- #10703 docs(specs): propose CRM notes and activity rollup — by haxiorz · merged 2026-12-17 · CI + smoke only
- #11632 docs(specs): define harness side-task capture and sweep — by matgren · merged 2026-12-15 · CI + smoke only
- #12628 docs(specs): define destructive CLI reset safeguards — by open-mercato-maintenance · merged 2026-12-15 · CI + smoke only
- #12645 docs(specs): routed module queues adoption & scalability plan (OSS) — by pkarw · merged 2026-12-15 · CI + smoke only
- #12669 docs(calendar-sync): design provider setup in Calendar Hub — by pkarw · merged 2026-12-16 · Spot check
- #12692 docs(specs): OSS telemetry, HTTP & queue job observer seams — by kmrosiek · merged 2026-12-20 · CI + smoke only
- #12751 fix(guided-tours): run integration specs on isolated app instance — by kmrosiek · merged 2026-12-17 · CI + smoke only
- #12752 docs(agents): resolve the selected organization in agent, review and QA rules — by kmrosiek · merged 2026-12-16 · CI + smoke only
- #12850 test(platform): consolidate OAuth, Money checker, and webhook regressions — by pkarw · merged 2026-12-17 · CI + smoke only
- #12869 docs(query-index): preserve entity exclusion design provenance — by pkarw · merged 2026-12-16 · CI + smoke only
- #12889 test(ui): consolidate message coverage and pending clarity plan — by pkarw · merged 2026-12-17 · CI + smoke only
- #12966 test(customers): select existing tag suggestion in TC-CRM-12871 — by kmrosiek · merged 2026-12-17 · CI + smoke only
- #12987 docs(ui): reconcile readable view-only form design — by pkarw · merged 2026-12-17 · CI + smoke only
- #12995 fix(ci): wait for bootstrap test subprocess output — by pkarw · merged 2026-12-17 · CI + smoke only
- #13064 test(forms): wait for the invitation form title — by pkarw · merged 2026-12-18 · CI + smoke only
- #13065 test(customers): scope linked-person search to table rows — by pkarw · merged 2026-12-18 · CI + smoke only
- #13067 test(create-app): sync the specialized registry integration test — by pkarw · merged 2026-12-18 · CI + smoke only
- #13112 test(apikeys): hard-delete TC-APIKEY-009 custom entity rows in cleanup — by patzick · merged 2026-12-18 · CI + smoke only
- #13120 fix(dataexit): isolate full-tenant GDPR integration fixtures (13098) — by open-mercato-maintenance · merged 2026-12-18 · CI + smoke only
- #13132 docs(specs): query index cleanup after hard deletes — by open-mercato-maintenance · merged 2026-12-18 · CI + smoke only
- #13360 test(api): isolate mocks in api-dispatcher.integration.test.ts — by kmrosiek · merged 2026-12-20 · CI + smoke only
- #13366 test(communicationchannels): keep live reaction updates in refusal QA (8078) — by pkarw · merged 2026-12-19 · CI + smoke only
- #13372 test(promotions): retry pre-hydration code type select click in TC-PROM-083 — by pkarw · merged 2026-12-19 · CI + smoke only
- #13387 test(search): cover row-authorized Cmd+K global search in the browser (10441) — by pkarw · merged 2026-12-19 · CI + smoke only
- #13410 docs(specs): lightweight Enterprise APM module — by kmrosiek · merged 2026-12-21 · CI + smoke only
- #13429 docs(specs): characterize the CRUD write lifecycle — by pkarw · merged 2026-12-20 · CI + smoke only
- #13438 docs(specs): define Sales audit snapshot storage — by pkarw · merged 2026-12-20 · CI + smoke only
- #13457 test(ai-assistant): retry marked verification throttles in hybrid MCP coverage — by pkarw · merged 2026-12-20 · CI + smoke only
- #13523 test(api): resolve the generated dispatcher facade mock consistently across suites — by pkarw · merged 2026-12-21 · CI + smoke only
- #13542 fix(cli): restore telemetry fixture exports — by pkarw · merged 2026-12-21 · CI + smoke only
- #13543 docs(specs): clarify CRUD interceptor failures and PUT version headers — by pkarw · merged 2026-12-21 · CI + smoke only
- #13559 test(customeraccounts): cover portal role saves and catalog failures — by pkarw · merged 2026-12-21 · Must test
- #13560 docs(specs): replace Resend with Scaleway TEM in Enterprise deployments — by pkarw · merged 2026-12-21 · CI + smoke only
- #13573 test(customers): stabilize TC-CRM-031 keyboard fixture order — by pkarw · merged 2026-12-21 · CI + smoke only
- #13614 test(customer-groups): stabilize approval email recipient fixture — by pkarw · merged 2026-12-22 · CI + smoke only
- #13696 docs(specs): catalog pricing view permission (11670) — by pkarw · merged 2026-12-22 · CI + smoke only
- #13850 docs(specs): Enterprise APM scalability-safe rate-limit overruns & attack visibility — by pkarw · merged 2026-12-22 · Spot check
- #13854 test(customergroups): prove every order-lifecycle credit case against the cached credit-account list — by adeptofvoltron · merged 2026-12-23 · CI + smoke only
- #13867 test(security): automate signed request body-limit HTTP coverage (8362) — by pkarw · merged 2026-12-22 · CI + smoke only
- #14027 test(auth): cover Users organization switching and restricted visibility in browser (8466) — by adeptofvoltron · merged 2026-12-22 · CI + smoke only
- #14030 test(security): automate localized TOTP setup error and retry browser regression (10105) — by pkarw · merged 2026-12-23 · CI + smoke only
- #14043 docs(changelog): add the 0.11.0 entry — by open-mercato-assistant · merged 2026-12-23 · CI + smoke only
- #14072 docs(specs): standardize consistent read-only pattern across backend detail UI — by pkarw · merged 2026-12-23 · CI + smoke only
- #14101 test(notifications): verify notification bell isolation in the browser (9355) — by pkarw · merged 2026-12-23 · CI + smoke only
- #14112 docs(specs): typed module API route authentication — by pkarw · merged 2026-12-23 · CI + smoke only
- #14141 docs(specs): per-tool MCP mutation modes and policies UI — by kmrosiek · merged 2026-12-26 · CI + smoke only
- #14143 docs(specs): add central enricher presence guard specification (14136) — by kmrosiek · merged 2026-12-26 · CI + smoke only
- #14186 test(integration): raise the external email budget in specs that send as the shared tenant — by patzick · merged 2026-12-26 · CI + smoke only
- #14335 docs(specs): add native agent input attachments specification — by kmrosiek · merged 2026-12-28 · CI + smoke only
- #14383 docs(specs): Enterprise tenant-scoped queue payload encryption — by pkarw · merged 2026-12-26 · CI + smoke only
- #14622 fix(webhooks): build test signing secrets at runtime to clear secret-scanning alerts (14619) — by pkarw · merged 2026-12-29 · CI + smoke only
- #7425 test(customers): integration coverage for sibling-panel refresh after Mark done (6933) — by kamyyylo · merged 2026-12-15 · CI + smoke only
- #10009 docs(specs): calendar sync hub + Google Calendar provider — by wojciechsoczynskithey · merged 2026-12-15 · CI + smoke only
- #11033 docs(specs): align multi-currency with the merged NBP average-rate provider — by mikoajp · merged 2026-12-15 · CI + smoke only
- #11104 docs(specs): define business rule endpoint exclusions — by open-mercato-maintenance · merged 2026-12-15 · CI + smoke only
- #11350 docs: record integration fixture drift lessons — by open-mercato-maintenance · merged 2026-12-15 · CI + smoke only
- #11480 docs(bookings): bookings module prototype, design round of 25 November — by marta-zieminska · merged 2026-12-15 · Spot check
- #11559 fix(wms): keep list tables mounted while a filter or sort refetches (11465) — by oskarwoj · merged 2026-12-15 · CI + smoke only
- #11838 docs(runtime): call out the 409 branches in the unexpected-500 intro — by marcinwadon · merged 2026-12-15 · CI + smoke only
- #11879 docs: link the README to the guided demo — by stan-swicz · merged 2026-12-15 · CI + smoke only
- #11897 docs(github): add kpudlik to Evojam certified partners — by abankowski · merged 2026-12-15 · CI + smoke only
- #12264 test(deps): make protobufjs security guard tolerate patched bumps — by patzick · merged 2026-12-17 · CI + smoke only
- #12313 docs(sdlc): allow self-QA sign-off on risk-high PRs with needs-qa — by kmrosiek · merged 2026-12-15 · CI + smoke only
- #12507 docs(upgrade-notes): add fragment for webhook response body bounds (7226) — by ahksammich · merged 2026-12-15 · CI + smoke only
- #12531 ci: shard core-timezone job — by patzick · merged 2026-12-15 · CI + smoke only
- #12651 test(customers): cover deal mobile overflow in English and Polish — by pkarw · merged 2026-12-15 · CI + smoke only
- #12652 fix(warrantyclaims): diagnose upload probe limit mismatches (8504) — by pkarw · merged 2026-12-15 · CI + smoke only
- #12757 docs(specs): plan bookings as its own package — by marta-zieminska · merged 2026-12-16 · CI + smoke only
- #12939 test(cache): measure sealed CRUD list latency and Vault key resolution (12848) — by kmrosiek · merged 2026-12-17 · CI + smoke only
- #12954 test(customers): add browser integration test for TagsSection RBAC gating — by kmrosiek · merged 2026-12-17 · CI + smoke only
- #13039 test(cli): cover init account domains through sign-in (8342) — by open-mercato-maintenance · merged 2026-12-17 · Covered by automatic QA
- #13107 docs(release): clarify routing for merged backport repairs — by pkarw · merged 2026-12-18 · CI + smoke only
- #13314 fix(catalog): reuse the admin session in the stale variant conflict test (8084) — by pkarw · merged 2026-12-19 · CI + smoke only
- #13382 test(ui): verify Markdown toolbar popups inside elevated dialogs — by pkarw · merged 2026-12-19 · CI + smoke only
- #13416 docs(catalog): map product kind presets to built-in variant behavior — by pkarw · merged 2026-12-20 · CI + smoke only
- #13417 fix(create-app): probe macOS sandbox startup before evaluator tests — by pkarw · merged 2026-12-20 · CI + smoke only
- #13435 docs(specs): plan CLI and module-registry decomposition (3623) — by pkarw · merged 2026-12-20 · CI + smoke only
- #13479 test(catalog): fill product SKU field in TC-CAT-001 — by patzick · merged 2026-12-20 · CI + smoke only
- #13512 docs(ui): keep heading-level changes in the SPEC-001 changelog table (5684) — by pkarw · merged 2026-12-21 · CI + smoke only
- #13513 test(ui): isolate heading semantics from injection and layout checks (5685) — by pkarw · merged 2026-12-22 · CI + smoke only
- #13514 test(checkout): derive required control count from customer field defaults (8164) — by pkarw · merged 2026-12-21 · CI + smoke only
- #13785 docs(auth): reconcile credential-policy compatibility spec (8601) — by pkarw · merged 2026-12-22 · CI + smoke only
- #14028 test(auditlogs): cover translated generic redo failure in the browser (8512) — by adeptofvoltron · merged 2026-12-22 · CI + smoke only
- #14056 test(planner): verify write authorization across handler branches (4119) — by pkarw · merged 2026-12-23 · CI + smoke only
- #14057 test(ai-assistant): verify database exclusion for approval claims (5808) — by pkarw · merged 2026-12-23 · CI + smoke only
- #14170 docs(lessons): remove leftover merge-conflict marker — by patzick · merged 2026-12-23 · CI + smoke only
- #14206 docs(wms): specify deterministic WMS performance seeding — by kmrosiek · merged 2026-12-26 · CI + smoke only
- #14230 docs(specs): finalize Enterprise APM rate-limit overruns spec after pre-implementation audit — by kmrosiek · merged 2026-12-26 · CI + smoke only
- #14312 docs(specs): specify single-stage removal of OpenCode runtime and legacy Command Palette — by kmrosiek · merged 2026-12-26 · CI + smoke only
- #14313 docs(agentorchestrator): add UI-defined agents specification — by kmrosiek · merged 2026-12-26 · CI + smoke only

**entities** (5)

- #11625 fix(entities): scope batch metadata to the selected organization — by open-mercato-maintenance · merged 2026-12-14 · Spot check
- #13662 feat(entities): add check-kms-readiness CLI command (11658) — by pkarw · merged 2026-12-22 · Must test
- #13019 fix(entities): validate UUIDs before encryption key rotation — by pkarw · merged 2026-12-17 · CI + smoke only
- #13579 fix(entities): pass server entity column options to encryption field picker (7957) — by pkarw · merged 2026-12-22 · Spot check
- #13601 fix(entities): validate integer/float custom fields by kind and let numeric custom fields be cleared (13538) — by adeptofvoltron · merged 2026-12-22 · Spot check

**gateway_autopay** (1)

- #11936 fix(gateway-autopay): stop sending unrecognized Autopay returns to the success page — by autopaylab · merged 2026-12-21 · Must test

**api_keys** (5)

- #12290 fix(apikeys): let apikeys add bind the key to an owner with --ownerEmail (12288) — by kamilmichalski0 · merged 2026-12-21 · Must test
- #13765 fix(apikeys): align tenant-wide key creation with creator tenant (8444) — by pkarw · merged 2026-12-22 · CI + smoke only
- #14250 fix(workflows): enforce personal ACL restrictions on CALLAPI one-time keys (13909) — by pkarw · merged 2026-12-26 · CI + smoke only
- #14393 refactor(customers): migrate perfSeed onto shared perfSeed kit — by kmrosiek · merged 2026-12-29 · Must test
- #13086 feat(apikeys): declare ACL feature dependencies — by open-mercato-maintenance · merged 2026-12-18 · CI + smoke only

**auth** (31)

- #12377 fix(auth): read the module registry in ensureCustomRoleAcls under ESM — by duldul · merged 2026-12-20 · Must test
- #12502 fix(auth): correct reset notification delivery and catalogue (12483) — by open-mercato-maintenance · merged 2026-12-15 · Must test
- #12553 fix(auth): revoke prior staff credentials on CLI password changes (12550) — by open-mercato-maintenance · merged 2026-12-15 · CI + smoke only
- #12984 fix(security): enforce record-lock target read access and sales widget document permissions — by pkarw · merged 2026-12-18 · Must test
- #13024 fix(core): stabilize auth/directory pagination, fix feature toggle updates, and reject reversed staff segments — by pkarw · merged 2026-12-18 · CI + smoke only
- #13122 fix(security): harden record-lock force-release, RBAC null scope and 12984 follow-ups — by kmrosiek · merged 2026-12-29 · Must test
- #13152 fix(messages): narrow reassigned channel detail access and drop stale inbox state — by pkarw · merged 2026-12-18 · Must test
- #13228 fix(core): repair queue inspection, account restoration, and discounted unit prices — by pkarw · merged 2026-12-19 · Must test
- #13270 fix(qa): resolve five QA bugs across RBAC, catalog price kinds, search reindex, deals, and CRM roles (9072, 8866, 7369, 9074, 8879) — by pkarw · merged 2026-12-19 · Must test
- #13398 fix(auth): authorize grants in every organization they apply to — by kmrosiek · merged 2026-12-26 · CI + smoke only
- #13699 fix(auth): stop trusting unscoped isSuperAdmin claims and tenant-less API keys (5580) — by pkarw · merged 2026-12-22 · CI + smoke only
- #14060 fix(security): rate limit authenticated password confirmation (13195) — by pkarw · merged 2026-12-23 · Must test
- #14082 fix(auth): use a single target for user and role deletes (13255) — by pkarw · merged 2026-12-23 · Must test
- #13540 feat(auth): cache canonical staff grants behind a short opt-in TTL (2978) — by pkarw · merged 2026-12-21 · Must test
- #13697 feat(catalog): add catalog.pricing.view permission to hide prices — by pkarw · merged 2026-12-22 · Must test
- #13750 fix(configs): resolve date & time settings polish inconsistencies (9626) — by pkarw · merged 2026-12-22 · Must test
- #14187 fix(auth): reserve module-declared role names and bind role sync to seeded roles (13885) — by pkarw · merged 2026-12-24 · Must test
- #14226 fix(auth): group IPv6 /64 prefixes and add per-account and recipient rate limits (13907) — by pkarw · merged 2026-12-26 · Must test
- #14233 fix(auth): reserve execution-principal role prefixes and verify role ownership (13927) — by pkarw · merged 2026-12-26 · CI + smoke only
- #14239 fix(agentorchestrator): enforce named reviewer assignment when disposing proposals (13895) — by pkarw · merged 2026-12-24 · CI + smoke only
- #14303 fix(auth): require all-organization access for tenant-wide settings writes (13902) — by pkarw · merged 2026-12-26 · Must test
- #14408 fix(dataexit): enforce superadmin and user target guards in subject erasure (13877) — by pkarw · merged 2026-12-27 · CI + smoke only
- #14748 feat(agentorchestrator): add UI-defined agent authoring APIs, commands, and cockpit UI — by kmrosiek · merged 2026-12-29 · Must test
- #14024 fix(auth): stop role-filter permission flashes for Users readers without role access (8481) — by adeptofvoltron · merged 2026-12-26 · Spot check
- #14598 fix(shared,auth): return 404 on cross-tenant write scope mismatch and unknown user ACL (13964) — by pkarw · merged 2026-12-28 · CI + smoke only
- #14018 feat(paymentgateways): declare ACL feature dependencies — by pkarw · merged 2026-12-22 · Must test
- #14021 feat(scheduler): declare ACL feature dependencies — by pkarw · merged 2026-12-22 · Must test
- #14462 fix(auth,configs): localize load errors and add retry on time zone and date settings pages — by pkarw · merged 2026-12-27 · Spot check
- #13864 fix(auth): report and retry assigned-role lookup failures — by pkarw · merged 2026-12-22 · Must test
- #13761 fix(auth): set autocomplete="new-password" on user edit password field (10088) — by pkarw · merged 2026-12-22 · Spot check
- #13060 fix(auth): restore the login background shapes with less paint work — by pkarw · merged 2026-12-18 · Must test

**ui** (16)

- #12453 fix(ui): return cross-origin 401/403 responses to the caller — by duldul · merged 2026-12-26 · Must test
- #13282 fix(ui): isolate saved CRM filters and undo history by workspace (11106) — by haxiorz · merged 2026-12-19 · Must test
- #13563 fix(ui): show translated boolean labels in truncated table cells (8416) — by pkarw · merged 2026-12-21 · Must test
- #14041 fix(ui): remove duplicate table view customization button (2035) — by pkarw · merged 2026-12-23 · Must test
- #14044 fix(ui): forward submit.ariaDescribedBy in FormActionButtons — by pkarw · merged 2026-12-23 · Spot check
- #14452 fix(ui): keep dialogs open when Escape closes a nested select or popup — by pkarw · merged 2026-12-27 · Must test
- #13331 feat(ui): forward today to DateRangePicker and guard Today with min/max — by pkarw · merged 2026-12-19 · Must test
- #13345 refactor(ui): share poll and SSE feed hooks for messages and notifications — by pkarw · merged 2026-12-20 · Must test
- #13180 fix(ai): encode deep-link conversation id in AI assistant API paths — by pat-lewczuk · merged 2026-12-21 · Covered by automatic QA
- #13034 fix(ui): include sidebar section titles in navigation search — by kmrosiek · merged 2026-12-17 · Covered by automatic QA
- #13106 fix(crm): preserve active edits when the form panel resizes — by pkarw · merged 2026-12-18 · Must test
- #13286 fix(ui): disable Cancel while AI mutation confirm is in flight (8860) — by pkarw · merged 2026-12-19 · Must test
- #13330 fix(ui): dismiss the organization switcher before opening notifications (9433) — by pkarw · merged 2026-12-19 · Must test
- #12298 fix(ui): no button nested in a button in the advanced filter multi-value picker — by pat-lewczuk · merged 2026-12-16 · Must test
- #14025 refactor(ui): consolidate NumberInput locale serialization (8557) — by adeptofvoltron · merged 2026-12-23 · Must test
- #12666 fix(attachments): submit Edit attachment metadata dialog on Cmd/Ctrl+Enter (12433) — by pidubiel · merged 2026-12-15 · Must test

**shared** (14)

- #12458 feat(webhooks): enforce source-specific replay windows — by open-mercato-maintenance · merged 2026-12-15 · Must test
- #12616 fix(shared): evaluate each app module once in CLI and worker processes (8634) — by kmrosiek · merged 2026-12-15 · Must test
- #12702 fix(auth): extend bounded Argon2id verification padding (11489) — by open-mercato-maintenance · merged 2026-12-16 · CI + smoke only
- #13735 fix(query): decorrelate grouped $or join predicates to prevent price search timeouts (13730) — by kmrosiek · merged 2026-12-23 · CI + smoke only
- #14099 fix(commands): preserve interceptor execution without a principal — by pkarw · merged 2026-12-23 · CI + smoke only
- #14614 fix(shared): guard htmlToPlainText against deeply nested HTML DoS (14613) — by pkarw · merged 2026-12-28 · CI + smoke only
- #13430 refactor(crud): characterize write lifecycle and extract PUT execution — by pkarw · merged 2026-12-22 · CI + smoke only
- #13562 feat(shared): pass request context to CRUD list transforms — by pkarw · merged 2026-12-22 · Must test
- #13577 fix(shared): re-run HMR-re-registered command loaders in development (12447) — by adeptofvoltron · merged 2026-12-22 · CI + smoke only
- #13594 fix(shared): bundle image, font and stylesheet imports in CLI/worker bootstrap (12430) — by adeptofvoltron · merged 2026-12-22 · Must test
- #14210 feat(shared): add shared deterministic perf-seed infrastructure kit — by kmrosiek · merged 2026-12-26 · CI + smoke only
- #13596 feat(shared): acquireAdvisoryXactLock for advisory locks inside the caller's transaction — by adeptofvoltron · merged 2026-12-22 · CI + smoke only
- #14403 fix(encryption): store policyMemo state on globalThis across Next.js chunks (14400) — by kmrosiek · merged 2026-12-28 · CI + smoke only
- #14135 fix(logger): avoid Edge Runtime warning in pretty transport — by kmrosiek · merged 2026-12-23 · CI + smoke only

**example** (7)

- #12503 fix(webhooks): scope outbound delivery and bound response reads — by pkarw · merged 2026-12-16 · Must test
- #12786 fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes — by pkarw · merged 2026-12-17 · Must test
- #12999 fix(platform,auth,cli): bundle 5 auth quota, encryption, command-recovery, CLI, and Vite security fixes — by pkarw · merged 2026-12-18 · Must test
- #14228 feat(shared): add central enricher presence guard and post-commit write invalidation (14136) — by kmrosiek · merged 2026-12-26 · Must test
- #12875 fix(example): gate customer-priority-detail widget on example features (12870) — by kmrosiek · merged 2026-12-16 · Covered by automatic QA
- #13332 refactor(shared): unify UUID checks and stable schedule UUID helpers — by pkarw · merged 2026-12-19 · CI + smoke only
- #13110 fix(example): keep dashboard task controls within narrow cards — by open-mercato-maintenance · merged 2026-12-18 · Must test

**.gitignore** (3)

- #12513 feat(storage): add pluggable storage providers, cross-module storage API, and Enterprise cloud drivers — by pkarw · merged 2026-12-15 · Must test
- #10077 feat(storefront-ui): add the storefront design system package — by zielivia · merged 2026-12-17 · Must test
- #13489 feat(apm): add lightweight Enterprise APM module — by kmrosiek · merged 2026-12-23 · Must test

**cli** (20)

- #12549 fix(queue): address nine scheduler and queue readiness findings — by pkarw · merged 2026-12-15 · Must test
- #12611 fix(cli): resolve dynamic worker concurrency at runtime (12602) — by kmrosiek · merged 2026-12-15 · CI + smoke only
- #12612 fix(shared): stop duplicate command registration from crashing CLI and worker processes (8634) — by kmrosiek · merged 2026-12-15 · Must test
- #12866 fix(cli): confirm and scope destructive reset operations — by pkarw · merged 2026-12-17 · Must test
- #12967 feat(auth): revoke staff and customer sessions in bulk — by open-mercato-maintenance · merged 2026-12-17 · Must test
- #13063 fix(cli): redact production bootstrap credentials and command diagnostics — by pkarw · merged 2026-12-18 · Must test
- #13109 fix(sales): preserve document currency for items and shipping charges — by open-mercato-maintenance · merged 2026-12-20 · Must test
- #12706 feat(runtime): bound deferred shutdown hooks and run on CLI exit (12705) — by kmrosiek · merged 2026-12-16 · Must test
- #13004 fix(cli): bundle the OpenAPI route graph for node24 so JSON import attributes survive (8639) — by pkarw · merged 2026-12-18 · CI + smoke only
- #13405 fix(cli): include plain and legacy per-method API files in the OpenAPI spec (11965) — by adeptofvoltron · merged 2026-12-20 · Must test
- #13569 fix(customers): keep CRM results current and avoid repeated reads (13566) — by haxiorz · merged 2026-12-21 · Must test
- #13436 refactor(cli): decompose command and registry processing (3623) — by pkarw · merged 2026-12-20 · Must test
- #13033 fix(cli): bound module-facts syntax-tree cache to stay under worker heap cap — by kmrosiek · merged 2026-12-17 · CI + smoke only
- #13214 fix(cli): reject path-traversing package entity names in entity-ids generator — by pat-lewczuk · merged 2026-12-22 · Covered by automatic QA
- #12240 fix(cli): make the production startup lock path configurable (12065) — by open-mercato-maintenance · merged 2026-12-16 · Must test
- #13213 fix(cli): refuse module catalog data that would put shell metacharacters into printed install commands — by pat-lewczuk · merged 2026-12-23 · Covered by automatic QA
- #13349 feat(cli): bound lazy per-queue worker lifecycles (2971) — by pkarw · merged 2026-12-21 · CI + smoke only
- #13645 fix(messages): align TC-API-MSG-020 token hashing secret with app env (10555) — by pkarw · merged 2026-12-21 · CI + smoke only
- #13658 fix(cli): reject terminal control sequences in module catalog indexes — by pkarw · merged 2026-12-21 · CI + smoke only
- #14736 fix(cli): build Resend stub webhook signing secret at runtime to clear secret-scanning alert 2 (14735) — by pkarw · merged 2026-12-29 · CI + smoke only

**audit_logs** (8)

- #12554 fix(crud): remediate 12 CRUD, query, export, pagination, and command-recovery findings from 1.0 review — by pkarw · merged 2026-12-16 · Must test
- #11442 fix(auditlogs): clarify undo history and operation feedback — by open-mercato-maintenance · merged 2026-12-15 · Must test
- #12976 fix(csv): preserve regional export fields with an explicit separator — by pkarw · merged 2026-12-18 · Must test
- #13627 feat(sales): accept imported invoices as the source system issued them — by pkarw · merged 2026-12-22 · Must test
- #13865 fix(eudr): explain refused undo recovery and retire stale undo actions — by pkarw · merged 2026-12-23 · Spot check
- #14248 fix(sales): strip payment and shipping provider secrets from snapshots and audit logs (13924) — by pkarw · merged 2026-12-26 · Must test
- #10593 fix(auditlogs): resolve actors by canonical identity (7407) — by open-mercato-maintenance · merged 2026-12-15 · CI + smoke only
- #11082 fix(auditlogs): distinguish Spanish generic redo failure — by open-mercato-maintenance · merged 2026-12-15 · CI + smoke only

**cart** (16)

- #12567 fix(cart): require the buyer's own session for an identified cart on /api/cart/current — by adeptofvoltron · merged 2026-12-15 · Must test
- #14772 fix(cart): enforce per-organization cart.proposals.view scope (14765) — by pkarw · merged 2026-12-29 · CI + smoke only
- #12746 feat(cart): resolve buyer identity for trusted carts and seed pay-link carts with a fixed line price — by adeptofvoltron · merged 2026-12-16 · Must test
- #12950 feat(cart): checkout seam on cartService — attempt fence, request-based lock, checkout view, sales snapshot and conversion line map — by adeptofvoltron · merged 2026-12-17 · Must test
- #13017 feat(cart): cartService reads for staff tools — basket by organization or token, proposal lines — by adeptofvoltron · merged 2026-12-17 · CI + smoke only
- #13020 feat(cart): admin cart API — list, detail and forced re-price — by adeptofvoltron · merged 2026-12-17 · Must test
- #13232 fix(qa): resolve five QA bugs across staff search, cart pricing/promotions, and agent i18n (7018, 7879, 7710, 7709, 5979) — by pkarw · merged 2026-12-19 · Must test
- #13312 feat(cart): proposal carts — author, reject, expire and purge — by adeptofvoltron · merged 2026-12-19 · Must test
- #13348 feat(cart): purchase-approval gate in cart.lock and live requiresApproval — by adeptofvoltron · merged 2026-12-20 · Must test
- #13852 feat(cart): request purchase approval for a cart and keep it in step with the cart lifecycle — by adeptofvoltron · merged 2026-12-23 · Must test
- #14020 feat(checkout): select delivery and payment with server-priced quoted totals and delivery promotions (B.3) — by adeptofvoltron · merged 2026-12-23 · Must test
- #14109 fix(cart): keep free gift line quantities synced with promotion evaluations (13920) — by pkarw · merged 2026-12-23 · Must test
- #14191 feat(cart): admin cart list and detail pages — by adeptofvoltron · merged 2026-12-26 · Must test
- #14402 feat(cart): add detail page injection spots for actions and sections — by pkarw · merged 2026-12-26 · Must test
- #13129 feat(cart): full abandonment payload and promotion-code release when a basket ends — by adeptofvoltron · merged 2026-12-18 · CI + smoke only
- #13679 fix(cart): preserve source line actor attribution during merge — by pkarw · merged 2026-12-22 · CI + smoke only

**data_exit** (4)

- #12595 fix(dataexit): scope onboardingexistingaccountnotices snapshot table — by patzick · merged 2026-12-14 · CI + smoke only
- #14249 fix(dataexit): enforce two-person erasure approval for API-key requests (13876) — by pkarw · merged 2026-12-24 · CI + smoke only
- #14484 fix(privacy): resolve erasure permissions in request organization (13934) — by pkarw · merged 2026-12-27 · Must test
- #14485 fix(dataexit): restrict SSE client payload fields on erasure and run events (13936) — by pkarw · merged 2026-12-27 · Must test

**enterprise** (5)

- #12607 fix(ci): classify agent pricing tables in RLS inventory and generate design registry before tests — by patzick · merged 2026-12-15 · Must test
- #12650 fix(rls): unblock OSS and standalone tenant tables (12648) — by pkarw · merged 2026-12-15 · Must test
- #14526 fix(security): normalize staff recovery codes once and cap failed attempts — by pkarw · merged 2026-12-29 · CI + smoke only
- #13669 fix(maintenance): load ioredis via dynamic import for Next.js NFT tracing (13667) — by kmrosiek · merged 2026-12-22 · CI + smoke only
- #14324 ci(enterprise): wire `@open-mercato/enterprise` Postgres integration tests into CI (14323) — by kmrosiek · merged 2026-12-26 · CI + smoke only

**core** (42)

- #12615 fix: unbreak main tests (promotions compat locales, price override interceptor mapping) — by kmrosiek · merged 2026-12-14 · CI + smoke only
- #12788 fix(core,storage-s3): rework warranty portal permissions, translation undo reindex, message email auth, and S3 credential isolation — by pkarw · merged 2026-12-17 · Must test
- #12951 fix(promotions): re-cancel a blocked revival after a live status change and keep one refusal notification per order — by adeptofvoltron · merged 2026-12-17 · Must test
- #12981 fix(commerce): bundle 6 catalog, promotions, sales, and payment-gateway fixes — by pkarw · merged 2026-12-17 · Must test
- #13000 fix(core,wms,ai): bundle 4 proposal deal facts, label write scope, catalog-WMS delete locks, and order credit fixes — by pkarw · merged 2026-12-18 · Must test
- #13029 fix(inbox): restore shared channel visibility and check action permissions — by pkarw · merged 2026-12-18 · Must test
- #13205 fix(forms): enforce role write policy on authenticated attachment upload — by pat-lewczuk · merged 2026-12-22 · CI + smoke only
- #13383 fix(promotions,sales,catalog): guard undo against stale state and history loss (8873) — by pkarw · merged 2026-12-20 · Must test
- #13451 fix(di): scope cached bootstrap encryption to the current request (2963) — by pkarw · merged 2026-12-20 · Must test
- #13576 fix(inboxops): preserve incoming orders and make proposal retries safe (13568) — by haxiorz · merged 2026-12-21 · Must test
- #14106 fix(customer-groups): audit and undo admin writes — by pkarw · merged 2026-12-23 · Must test
- #14116 fix(api): minimize authorization-denial logging (11207) — by pkarw · merged 2026-12-23 · CI + smoke only
- #14362 fix(encryption): add partial scope index on encryptionmaps and raise scope rows limit (14357) — by kmrosiek · merged 2026-12-28 · CI + smoke only
- #14363 fix(api): bind cache tenant around checkAuthorization in API dispatcher (14355) — by kmrosiek · merged 2026-12-28 · CI + smoke only
- #12743 feat(customergroups): add the credit account admin API, ledger and audited limit and hold updates — by adeptofvoltron · merged 2026-12-16 · Must test
- #12745 feat(customergroups): add purchase approvals with two decision slots, compare-and-set transitions and hourly expiry — by adeptofvoltron · merged 2026-12-17 · Must test
- #12766 feat(promotions): make delivery-method rules and delivery discounts authorable — by adeptofvoltron · merged 2026-12-16 · Must test
- #12775 feat(wms): release order stock holds on delete and hold them again when a cancelled or deleted order comes back — by adeptofvoltron · merged 2026-12-17 · CI + smoke only
- #12952 feat(customergroups): add undoable manual credit adjustments — by adeptofvoltron · merged 2026-12-17 · Must test
- #12974 feat(customergroups): add staff and portal purchase-approval routes — by adeptofvoltron · merged 2026-12-17 · Must test
- #13134 feat(customergroups): add a credit tab to customer person and company pages — by adeptofvoltron · merged 2026-12-18 · Must test
- #13135 fix(queryindex): purge known hard-deleted records — by open-mercato-maintenance · merged 2026-12-22 · CI + smoke only
- #13170 fix(qa): resolve five QA bugs across warranty claims, UI, catalog, staff, and audit logs (13083, 12223, 12083, 11972, 11909) — by pkarw · merged 2026-12-19 · Must test
- #13242 fix: resolve five QA issues in CRM and commerce — by pkarw · merged 2026-12-19 · Must test
- #13285 feat(customers): CRM relationship health (7700) — by haxiorz · merged 2026-12-19 · Must test
- #13351 feat(customergroups): notify staff of refused credit and audit credit exposure daily — by adeptofvoltron · merged 2026-12-20 · Must test
- #13440 feat(telemetry): add OSS metric, HTTP, and queue job observer seams — by kmrosiek · merged 2026-12-20 · Must test
- #13456 feat(customers): show last contacted date on people, companies and deals (7700) — by haxiorz · merged 2026-12-21 · Must test
- #13586 feat(customers): check expected owner on address updates — by pkarw · merged 2026-12-22 · CI + smoke only
- #14007 fix(shared): include tenant-wide rows in tenant scope filters (6029) — by pkarw · merged 2026-12-22 · Must test
- #14139 feat(customers): add line items and a calculated value to deals (7700) — by haxiorz · merged 2026-12-23 · Must test
- #14140 refactor(workflows): remove StepInstance.executionTimeMs usage ahead of 0.13.0 drop — by kmrosiek · merged 2026-12-23 · Must test
- #14151 feat(promotions): make benefit labels and generated codes discoverable — by pkarw · merged 2026-12-23 · Must test
- #14185 fix(customergroups): enforce organization scope on shared group writes (13883) — by pkarw · merged 2026-12-24 · CI + smoke only
- #13589 fix(onboarding): queue public signup emails to close timing oracle (5693) — by pkarw · merged 2026-12-22 · Must test
- #13659 refactor(shared): promote IP rate-limit preamble into enforceIpRateLimit (4184) — by pkarw · merged 2026-12-23 · Must test
- #14529 fix(auth, customeraccounts): equalize failed sign-in DB work across unknown and existing accounts (13969) — by pkarw · merged 2026-12-29 · Must test
- #13771 fix(deps): bump mammoth to 1.12.3 (CVE-2026-105219) — by pkarw · merged 2026-12-22 · CI + smoke only
- #13359 feat(promotions): show usage and clarify list saves (12689) — by pkarw · merged 2026-12-19 · Must test
- #12749 feat(testing): add non-superadmin multi-org and minimal-role integration fixtures — by kmrosiek · merged 2026-12-16 · CI + smoke only
- #13326 test(sales): submit custom lines once and require quote conversion — by pkarw · merged 2026-12-19 · CI + smoke only
- #13515 test(core): share worker ownership checks across CRM and Excel imports (8154) — by pkarw · merged 2026-12-21 · CI + smoke only

**Dockerfile** (13)

- #12649 feat(calendar-sync): add OSS calendar sync hub and Enterprise Google Calendar provider — by pkarw · merged 2026-12-17 · Covered by human QA
- #13838 feat(core,ci,ledger): bundle partner-request group 3 PRs (13790, 13163, 12990, 12986, 12985, 12970, 12808, 12806) — by pkarw · merged 2026-12-22 · Must test
- #14706 fix(docker): run production compose app and mcp services as non-root omuser — by kmrosiek · merged 2026-12-29 · Must test
- #12563 feat(search): add app-owned full-text providers and Enterprise adapters — by pkarw · merged 2026-12-16 · Must test
- #12568 feat(events): add PostgreSQL default and Core NATS cross-process event transport packages — by pkarw · merged 2026-12-15 · Must test
- #12571 feat(search): add app-owned npm vector store providers with pgvector and Qdrant packages — by pkarw · merged 2026-12-15 · Must test
- #12624 feat: ElevenLabs voice agents integration (enterprise) — by pat-lewczuk · merged 2026-12-22 · Must test
- #12756 feat(ledger): consolidate financial modules into `@open-mercato/ledger` with prototypes and reporting — by pkarw · merged 2026-12-16 · Must test
- #13611 feat(inboxops): ingest inbound email attachments and extract proposal details — by pkarw · merged 2026-12-24 · Must test
- #14029 feat(storefront): add the storefront app on the public storefront API — by zielivia · merged 2026-12-23 · Must test
- #14127 chore(telemetry): remove deprecated legacy New Relic host-agent preload and root config — by kmrosiek · merged 2026-12-26 · Must test
- #14128 refactor(scheduler): remove deprecated scheduler-trigger- packages and legacy provider aliases — by kmrosiek · merged 2026-12-23 · Must test
- #12764 refactor(core): remove marketingautomation module from core repository — by pkarw · merged 2026-12-16 · CI + smoke only

**payment_gateways** (4)

- #12655 fix(paymentgateways): keep partial captures refundable after cancellation (8225) — by open-mercato-maintenance · merged 2026-12-15 · Must test
- #14181 fix(paymentgateways): redact buyer PII and secrets from transaction metadata (13911) — by pkarw · merged 2026-12-24 · CI + smoke only
- #14242 fix(paymentgateways): validate reconciliation refund amount and surface field errors (14235) — by pkarw · merged 2026-12-24 · Must test
- #14302 fix(paymentgateways): cap refunds at the captured amount (13996) — by pkarw · merged 2026-12-26 · Must test

**sso** (4)

- #12686 fix(sso): require explicit local roles for new mappings (12683) — by open-mercato-maintenance · merged 2026-12-16 · Spot check
- #12854 fix(security): consolidate proxy framing and SSO transaction locks — by pkarw · merged 2026-12-17 · Must test
- #14240 fix(sso): require fresh client secret when issuer or client ID changes (13905) — by pkarw · merged 2026-12-24 · Spot check
- #14300 fix(sso): encrypt OIDC client secrets at rest (13932) — by pkarw · merged 2026-12-26 · Must test

**checkout** (12)

- #12739 fix(checkout): scope pay links to the selected organization (12725) — by open-mercato-maintenance · merged 2026-12-16 · Spot check
- #13058 fix(checkout): render payer email variables as plain text — by pkarw · merged 2026-12-18 · Must test
- #13752 fix(money): resolve precision follow-ups from 7324 (9429) — by pkarw · merged 2026-12-22 · Must test
- #14032 fix(api): bound public request bodies (13173) — by pkarw · merged 2026-12-23 · Must test
- #10721 fix(api): declare OpenAPI success response schemas for payment status and checkout links — by open-mercato-maintenance · merged 2026-12-15 · CI + smoke only
- #12586 feat(checkout): add the checkout session aggregate (B.1) — by adeptofvoltron · merged 2026-12-15 · Must test
- #13102 feat(checkout): add checkout session routes with buyer binding, step navigation, rate limits and session expiry (B.1) — by adeptofvoltron · merged 2026-12-18 · Must test
- #13341 feat(checkout): quote delivery rates with a store flat-rate fallback (B.3) — by adeptofvoltron · merged 2026-12-22 · Must test
- #12994 fix(checkout): localize customer details on public payment links — by pkarw · merged 2026-12-17 · Must test
- #14749 fix(checkout): enforce per-recipient and per-link budgets on pay-link failure emails (14632) — by pkarw · merged 2026-12-29 · CI + smoke only
- #12767 fix(i18n): consolidate checkout Spanish and promotions audit label translations (12081) — by pkarw · merged 2026-12-16 · CI + smoke only
- #13755 fix(checkout): localize Donation campaign and Event ticket field sets (9266) — by pkarw · merged 2026-12-22 · Must test

**guided_tours** (2)

- #12748 fix(guided-tours): scope tour progress to selected organization (12730) — by kmrosiek · merged 2026-12-16 · Spot check
- #13046 fix(guided-tours): hide the account menu entry when tours are disabled — by open-mercato-maintenance · merged 2026-12-18 · Must test

**customers** (36)

- #12759 fix(customers): refresh calendar when switching organizations — by open-mercato-maintenance · merged 2026-12-16 · CI + smoke only
- #13052 fix(customers): enforce legacy activity write permissions — by pkarw · merged 2026-12-18 · Must test
- #14055 fix(customers): preserve CRM interaction attribution (13211) — by pkarw · merged 2026-12-23 · CI + smoke only
- #14086 fix(customers): authorize CRM email linking hints (13193) — by pkarw · merged 2026-12-23 · CI + smoke only
- #14088 fix(customers): scope CRM email browser refresh events (13181) — by pkarw · merged 2026-12-23 · Must test
- #14766 fix(customers): enforce authorized organization scope in todos and deal-status-vocabulary routes (14764) — by pkarw · merged 2026-12-29 · CI + smoke only
- #12790 feat(sales): preselect the customer's catalog price on new order and quote lines (12375) — by pkarw · merged 2026-12-17 · Must test
- #12876 fix(customers): respect canEdit in TagsSection autoSave mode and gate tag editing (12871) — by kmrosiek · merged 2026-12-17 · Spot check
- #12890 fix(customers): resolve createdByName server-side on CRM detail routes (12877) — by kmrosiek · merged 2026-12-16 · Must test
- #13263 feat(customers): add deterministic seed-perf CLI for performance datasets — by kmrosiek · merged 2026-12-21 · Covered by automatic QA
- #13288 fix(customers): apply deals list before interceptors to pipeline aggregate totals (10531) — by pkarw · merged 2026-12-19 · Must test
- #13389 fix(customers): enforce optimistic locking on role reassignment (8869) — by pkarw · merged 2026-12-21 · Spot check
- #13537 fix(customers): respect viewer permissions on legacy person and company details — by pkarw · merged 2026-12-22 · Must test
- #13584 fix(customers): edit, complete and filter native CRM tasks from the task list — by pkarw · merged 2026-12-22 · Must test
- #13632 fix(queryindex,search): keep soft-deleted customer profiles out of search (8638) — by pkarw · merged 2026-12-21 · Must test
- #14079 feat(ui,customers): enforce consistent DetailReadOnly pattern across detail components and CRM v2/deal pages — by pkarw · merged 2026-12-23 · Must test
- #13157 fix(ci): stabilize unit, company tab-sync, and integration test root causes — by pkarw · merged 2026-12-18 · Spot check
- #8669 fix(customers): contain activity calendars on phones — by haxiorz · merged 2026-12-16 · Must test
- #12815 fix(customers): Mark as done in the legacy Edit task dialog updates the task status (12735) — by kmrosiek · merged 2026-12-16 · Covered by automatic QA
- #12904 fix(customers): keep calendar validation inside the dialog body — by open-mercato-maintenance · merged 2026-12-17 · Must test
- #12933 fix(customers): roll default calendar event date forward past midnight at 23:xx — by pkarw · merged 2026-12-17 · CI + smoke only
- #13298 fix(customers): fix calendar week-view clipping, overflow names, narrow labels, focus ring, and Polish plurals (8878) — by pkarw · merged 2026-12-19 · Must test
- #13334 fix(customers): surface role save errors, refresh stale cards, and validate roleType/userId (8880) — by pkarw · merged 2026-12-19 · Spot check
- #13509 fix(customers): prevent stale schedule edits while activity history refreshes (11271) — by pkarw · merged 2026-12-21 · Must test
- #13839 fix(customers): open the parent picker from an empty company hierarchy — by haxiorz · merged 2026-12-22 · Must test
- #13840 fix(customers): separate agenda browsing from the activity date on save — by haxiorz · merged 2026-12-22 · Must test
- #13845 fix(customers): localize CRM linking dialog counters, settings, and company noun (8113) — by pkarw · merged 2026-12-22 · Must test
- #13849 fix(customers): restore keyboard focus when closing the activity picker from Agenda — by haxiorz · merged 2026-12-22 · Must test
- #14035 fix(customers): reject decimal deal probabilities without rewriting input (9307) — by pkarw · merged 2026-12-23 · Spot check
- #14045 fix(customers): contain activity types table overflow inside its card — by pkarw · merged 2026-12-23 · Must test
- #14047 fix(customers): wire aria-required, aria-invalid, and error links in DealCustomFieldControl — by pkarw · merged 2026-12-23 · Must test
- #14502 fix(customers): wrap long unbroken display names in RolesSection title (10269) — by pkarw · merged 2026-12-29 · Must test
- #14505 fix(customers): surface timeline drawer guard errors, label closing modals for timeline, and harden header contrast (9419) — by pkarw · merged 2026-12-29 · Spot check
- #14520 fix(customers): revive interaction snapshot dates on create redo (6473) — by pkarw · merged 2026-12-29 · CI + smoke only
- #13121 fix(customers): prevent calendar timezone footer hydration mismatch — by open-mercato-maintenance · merged 2026-12-18 · Spot check
- #13756 fix(customers): keep LinkEntityDialog full-width on mobile viewports (9230) — by pkarw · merged 2026-12-22 · Must test

**availability** (7)

- #12772 fix(commerce,wms): group 12 checkout, sales, catalog, availability, and WMS bug fixes — by pkarw · merged 2026-12-17 · Must test
- #12744 feat(availability): add the reservation hold table and make 'checkout' a system-only wms reservation source — by adeptofvoltron · merged 2026-12-16 · Must test
- #12975 feat(availability): reserve and release checkout stock holds through the wms reservation gate — by adeptofvoltron · merged 2026-12-17 · Must test
- #13108 feat(availability): commit checkout holds into order reservations and alert ops when an order's stock is lost — by adeptofvoltron · merged 2026-12-18 · Must test
- #13243 fix(qa): resolve five QA UI issues across deals pipeline, sales, e-commerce headers, and messages (12421, 12420, 12078, 11810, 11809) — by pkarw · merged 2026-12-19 · Must test
- #13266 fix(qa): fix child-org deal tasks, Windows recovery/CLI exit, availability pickers, and catalog table spots (11959, 9308, 9268, 12079, 11671) — by pkarw · merged 2026-12-19 · Must test
- #13315 feat(availability): expire abandoned checkout holds and reconcile them with wms reservations — by adeptofvoltron · merged 2026-12-19 · Must test

**communication_channels** (9)

- #12982 fix(customers): bundle 6 CRM authorization, calendar, composer, and conflict-label fixes — by pkarw · merged 2026-12-18 · Must test
- #13006 fix(communicationchannels): record the delivery on a provider copy stored before the success write — by pkarw · merged 2026-12-17 · Must test
- #13747 fix(communicationchannels): scope channel write and action routes to the selected organization (5077) — by pkarw · merged 2026-12-22 · CI + smoke only
- #14759 fix(communicationchannels): enforce validated selected organization across OAuth routes (14755) — by pkarw · merged 2026-12-29 · CI + smoke only
- #14126 fix(communicationchannels): make HTML-to-text conversion linear-time and tighten outbound HTML caps — by pkarw · merged 2026-12-23 · Must test
- #14177 fix(messages): restrict unsent draft access to author (13912) — by pkarw · merged 2026-12-23 · CI + smoke only
- #14409 fix(messages): hide BCC recipients from non-senders, forwards, and broadcasts (13961) — by pkarw · merged 2026-12-27 · Must test
- #12956 fix(communicationchannels): restore CRM preset boot — by haxiorz · merged 2026-12-17 · CI + smoke only
- #14179 fix(communicationchannels): keep outbound policy on scheduled mailbox sends — by patzick · merged 2026-12-23 · CI + smoke only

**events** (1)

- #12998 security(webhooks): preserve organization-restricted event delivery (2440) — by open-mercato-maintenance · merged 2026-12-17 · CI + smoke only

**staff** (12)

- #13001 fix(staff): redisplay custom time entry rate with the locale decimal separator (8768) — by pkarw · merged 2026-12-17 · Spot check
- #13225 fix(staff): scope availability rule-set references (13208) — by open-mercato-maintenance · merged 2026-12-21 · CI + smoke only
- #13704 fix(staff): validate authorUserId tenant scope on activity/comment create and update — by pkarw · merged 2026-12-22 · CI + smoke only
- #13310 fix(staff): show real entry author and restore backfilled segments on legacy undo (9080) — by pkarw · merged 2026-12-21 · Spot check
- #13585 fix(staff): reject job history end date before start date — by pkarw · merged 2026-12-21 · CI + smoke only
- #14111 fix(staff): gate project rate, currency, and budget fields on rates.view — by pkarw · merged 2026-12-23 · Spot check
- #14491 fix(staff): require staff.timesheets.rates.view for time-entry rate overrides (13984) — by pkarw · merged 2026-12-27 · Must test
- #13229 fix(staff): cap leave-request date range before expanding it into availability rules — by pat-lewczuk · merged 2026-12-21 · Must test
- #13724 fix(staff): refuse closing a report while an included timer is running (7926) — by pkarw · merged 2026-12-22 · CI + smoke only
- #13406 fix(staff): anchor approved leave days in the request's timezone (11149) — by adeptofvoltron · merged 2026-12-20 · CI + smoke only
- #14046 fix(staff): revive occurredAt date on activity create redo (6473) — by pkarw · merged 2026-12-23 · CI + smoke only
- #13757 fix(staff): use genitive plural entity label for filtered empty time entries (9263) — by pkarw · merged 2026-12-22 · Must test

**business_rules** (9)

- #13023 fix(workflows,businessrules): stop retrying CALLAPI refusals, gate bulk retry on parked PAUSED runs, and reject inverted rule windows — by pkarw · merged 2026-12-18 · CI + smoke only
- #13381 fix(businessrules): register API route manifests in standalone workers (7361) — by pkarw · merged 2026-12-20 · Must test
- #13661 fix(security): enforce structural tenant scope on detail GET routes (2825) — by pkarw · merged 2026-12-22 · CI + smoke only
- #14600 fix(security): scope custom API routes and SSO admin context to authorized organization (13899) — by pkarw · merged 2026-12-28 · CI + smoke only
- #13299 fix(businessrules): guard and record rule changes for undo (11202) — by haxiorz · merged 2026-12-21 · Must test
- #14461 fix(businessrules): handle duplicate and deleted Rule ID conflicts on create and update (7363) — by pkarw · merged 2026-12-27 · Spot check
- #11105 fix(businessrules): restrict OpenMercato action targets — by open-mercato-maintenance · merged 2026-12-15 · CI + smoke only
- #13303 fix(businessrules): show live rules, failed actions, eventType, and event entityId in execution logs (7360) — by pkarw · merged 2026-12-21 · Spot check
- #12575 feat(businessrules): condition builder with an editable JSON mode and a plain-language summary — by pat-lewczuk · merged 2026-12-27 · Must test

**sync-akeneo** (1)

- #13026 fix(sync-akeneo): reconcile historical attachment sizes (7567) — by open-mercato-maintenance · merged 2026-12-17 · Must test

**query_index** (11)

- #13114 fix(queryindex): keep globally blocked fields out of stored documents — by pkarw · merged 2026-12-18 · CI + smoke only
- #13474 fix(queryindex): reauthorize guard-transformed purge targets — by open-mercato-maintenance · merged 2026-12-20 · Must test
- #13663 fix(db): repair read-replica routing for CRUD, search, and RLS recovery — by kmrosiek · merged 2026-12-26 · Must test
- #13711 fix(queryindex): add partial active index on entityindexes for coverage counts (13708) — by kmrosiek · merged 2026-12-23 · CI + smoke only
- #14463 fix(queryindex): defer LEFT JOIN entityindexes past ORDER BY ... LIMIT in HybridQueryEngine (14404) — by kmrosiek · merged 2026-12-28 · CI + smoke only
- #13327 refactor(query): share PostgreSQL membership coverage across query engines (11098) — by pkarw · merged 2026-12-22 · CI + smoke only
- #13368 fix(query): optimize phase-1 encrypted sort with lean decrypt and top-k selection (11486) — by kmrosiek · merged 2026-12-20 · Must test
- #13467 fix(queryindex): honor entity blocklist in status, warmup, and subscribers and add search-tokens:purge CLI (13462) — by kmrosiek · merged 2026-12-22 · Must test
- #14006 fix(queryindex): match multi-value custom fields on custom entities by any value (10167) — by pkarw · merged 2026-12-23 · CI + smoke only
- #14333 fix(search): skip raw UUID values and technical dedup keys in searchtokens (14331) — by kmrosiek · merged 2026-12-29 · Must test
- #13740 fix(queryindex): avoid per-row key/kind resolution and full sort in customentitiesstorage encrypted scans (13739) — by kmrosiek · merged 2026-12-23 · CI + smoke only

**kms-driver-vault** (1)

- #13123 fix(kms-driver-vault): recover create-only key races — by open-mercato-maintenance · merged 2026-12-18 · Covered by automatic QA

**inbox_ops** (6)

- #13150 fix(inboxops): normalize outbound reply headers (8812) — by pkarw · merged 2026-12-18 · CI + smoke only
- #13990 fix(inboxops): roll back a refused execution claim in one transaction — by pkarw · merged 2026-12-22 · CI + smoke only
- #12923 fix(inboxops): audit externally completed actions — by open-mercato-maintenance · merged 2026-12-17 · Covered by automatic QA
- #14084 fix(inboxops): prevent webhook recipient parsing ReDoS and enforce pre-parse rate limiting (13926) — by pkarw · merged 2026-12-23 · CI + smoke only
- #14489 fix(inboxops): enforce permission, blocking-error, and scoped-entity checks on action completion (13988) — by pkarw · merged 2026-12-27 · CI + smoke only
- #14510 fix(inboxops): use system sender for incoming email messages (14000) — by pkarw · merged 2026-12-29 · Spot check

**documents** (5)

- #13191 fix(documents): coalesce and space collaboration content save stores per room — by pat-lewczuk · merged 2026-12-22 · Covered by automatic QA
- #13539 fix(documents): preserve edits across restores and correct sharing selections (13536) — by haxiorz · merged 2026-12-21 · Must test
- #13186 fix(documents): prevent exponential backtracking in PDF table header promotion — by pat-lewczuk · merged 2026-12-22 · Must test
- #13226 fix(documents): convert nested DOCX lists and tables once per subtree — by pat-lewczuk · merged 2026-12-22 · Covered by automatic QA
- #13754 fix(documents): stop detail header title from overlapping back link (9264) — by pkarw · merged 2026-12-22 · Must test

**maintenance** (2)

- #13206 fix(maintenance): cap the bypass form body read at 4 KB while streaming — by pat-lewczuk · merged 2026-12-21 · CI + smoke only
- #14218 fix(maintenance): prefer createRequire and named Redis export for ioredis (14214) — by kmrosiek · merged 2026-12-26 · CI + smoke only

**security** (6)

- #13224 fix(security): align backoffice MFA providers with enforcement (13207) — by open-mercato-maintenance · merged 2026-12-21 · CI + smoke only
- #14238 fix(security): enforce per-feature organization scope across MFA enforcement, sudo, and user routes (13901) — by pkarw · merged 2026-12-24 · Must test
- #14299 fix(security): keep portal MFA enforced when a narrower policy is off (13886) — by pkarw · merged 2026-12-24 · CI + smoke only
- #14241 fix(security): return wrong-code and attempts-exhausted errors during email OTP setup (14234) — by pkarw · merged 2026-12-24 · Must test
- #14500 fix(security): invalidate stale portal MFA setup challenges once an allowed factor is enrolled (13944) — by pkarw · merged 2026-12-29 · CI + smoke only
- #13744 fix(security): remove dead profile menu widgets and unused i18n key (5746) — by pkarw · merged 2026-12-22 · CI + smoke only

**planner** (4)

- #13240 fix(planner): bound date-specific availability replacements (13227) — by open-mercato-maintenance · merged 2026-12-21 · Must test
- #14125 fix(planner,staff): check availability and time-entry permissions in target organization (13928) — by pkarw · merged 2026-12-23 · CI + smoke only
- #13068 fix(planner): preserve availability hours in their declared timezone — by pkarw · merged 2026-12-18 · Spot check
- #14083 fix(i18n): localize seeded leave reasons and sales payment methods — by pkarw · merged 2026-12-23 · Spot check

**promotions** (4)

- #13276 fix(promotions): validate persisted rule-tree node IDs (13176) — by open-mercato-maintenance · merged 2026-12-21 · CI + smoke only
- #14108 fix(promotions): floor fractional quantities in unit selection (13922) — by pkarw · merged 2026-12-23 · Must test
- #14165 fix(promotions): evaluate per-unit selection in O(lines) and cap evaluate item quantities (13921) — by pkarw · merged 2026-12-23 · Must test
- #14453 fix(promotions): show promotion start and end dates on the list cards — by pkarw · merged 2026-12-27 · CI + smoke only

**search** (8)

- #13280 fix(search): exclude encrypted fields from full-text indexes by default (10175) — by haxiorz · merged 2026-12-19 · Must test
- #13301 fix(search): hide sensitive fields across aliases in AI record reads (8139) — by haxiorz · merged 2026-12-19 · CI + smoke only
- #13304 fix(search): hoist strategy availability cache to process scope (2981) — by pkarw · merged 2026-12-19 · Must test
- #14406 fix(search): replace OFFSET pagination and N+1 batch queries in fulltext reindex (14399) — by kmrosiek · merged 2026-12-29 · CI + smoke only
- #10661 fix(search): return a generic settings save error (3901) — by open-mercato-maintenance · merged 2026-12-15 · CI + smoke only
- #14307 fix(search): keep other records in full-text search when an unindexed record is deleted — by pkarw · merged 2026-12-26 · CI + smoke only
- #13088 feat(search): declare ACL feature dependencies — by open-mercato-maintenance · merged 2026-12-18 · CI + smoke only
- #14150 fix(search): keep topbar search type labels readable with long subtitles (14145) — by kmrosiek · merged 2026-12-23 · Must test

**sync_excel** (1)

- #13287 fix(syncexcel,wms): resolve CSV headers by column position (11108) — by pkarw · merged 2026-12-20 · Must test

**channel_gmail** (2)

- #13293 fix(channelgmail): bound inbound sync memory (13189) — by open-mercato-maintenance · merged 2026-12-22 · Must test
- #13390 fix(communicationchannels,channelgmail): prevent duplicate sends, read-back splits, and sent-copy duplicates (9077) — by pkarw · merged 2026-12-19 · Must test

**webhooks** (4)

- #13447 fix(webhooks): protect all outbound custom header values (13443) — by pkarw · merged 2026-12-20 · CI + smoke only
- #13866 fix(webhooks): claim inbound ingestions with atomic CAS lease (4744) — by pkarw · merged 2026-12-23 · CI + smoke only
- #12811 fix(webhooks): make Cancel and Back leave the Edit Webhook form — by kmrosiek · merged 2026-12-16 · Covered by automatic QA
- #13049 feat(webhooks): declare ACL feature dependencies — by open-mercato-maintenance · merged 2026-12-18 · Covered by automatic QA

**docker-compose.yml** (1)

- #13448 fix(ai-assistant): secure hybrid MCP key provisioning and reuse (13444) — by pkarw · merged 2026-12-20 · Must test

**storage_s3** (1)

- #13578 fix(storage-s3): scope tenant quota scan with S3 prefixes (2387) — by pkarw · merged 2026-12-26 · Must test

**docker-compose.fullapp.yml** (3)

- #13641 fix(docker): suppress examples and demo users in production init (10344) — by pkarw · merged 2026-12-22 · Must test
- #11298 fix(docker): pass FORMSENCRYPTIONMASTERKEY through fullapp compose — by mstaniaszek1998 · merged 2026-12-15 · Must test
- #13466 fix(search): stop no-op fulltext queue churn, isolate single-record indexing, and align Compose defaults (13461) — by kmrosiek · merged 2026-12-23 · Must test

**shipping_carriers** (2)

- #13749 fix(shippingcarriers): serialize parallel shipment cancellations (7403) — by pkarw · merged 2026-12-22 · CI + smoke only
- #14144 feat(shippingcarriers): show dispatch history and warn before repeat shipments — by pkarw · merged 2026-12-23 · Must test

**messages** (9)

- #13753 fix(messages,staff,queryindex): pass trusted tenant/org scope in event emit options (5087) — by pkarw · merged 2026-12-22 · CI + smoke only
- #14707 fix(messages): enforce tenant-scoped recipient validation and user lookups (14638) — by pkarw · merged 2026-12-29 · CI + smoke only
- #13335 fix(messages): prevent audit undo from re-arming non-undoable terminal actions (7347) — by pkarw · merged 2026-12-19 · CI + smoke only
- #14217 fix(messages): restrict action commands to message types and visible objects (13916) — by pkarw · merged 2026-12-24 · Must test
- #14474 feat(perf-seed): add seed-perf CLI fixture seeders for staff, ledger, warrantyclaims, and messages — by kmrosiek · merged 2026-12-28 · Must test
- #13371 fix(messages,sales): keep page heading accessible names clean — by pkarw · merged 2026-12-19 · Spot check
- #13841 fix(messages): include actionable objects and defaultActions in hasActions filter (2061) — by pkarw · merged 2026-12-22 · CI + smoke only
- #14503 fix(messages): reject non-uuid message id with 404 on resend-failed (10516) — by pkarw · merged 2026-12-29 · CI + smoke only
- #13684 feat(messages): clarify All folder bulk actions and draft status display — by pkarw · merged 2026-12-22 · Must test

**forms** (6)

- #13758 fix(forms): route portal PDF download through participant endpoint and localize errors (7564) — by pkarw · merged 2026-12-22 · Must test
- #13296 fix(forms): run submission commands and guard staff changes (11203) — by haxiorz · merged 2026-12-19 · CI + smoke only
- #14063 fix(forms): reject patternProperties and disallow unsafe JSON Schema keywords (13930) — by pkarw · merged 2026-12-23 · Must test
- #14694 fix(forms): omit staff-only fields from public form distribution and invitation definitions (14633) — by pkarw · merged 2026-12-28 · CI + smoke only
- #13022 fix(forms): honor personal invitation locale and return 404 for malformed resume-token IDs — by pkarw · merged 2026-12-17 · Must test
- #14482 fix(forms): reserve distribution response slot inside submit transaction (13995) — by pkarw · merged 2026-12-27 · CI + smoke only

**backups** (1)

- #13763 fix(backups): exclude superusers from rotation writer fence (13675) — by pkarw · merged 2026-12-22 · Must test

**dashboards** (1)

- #13764 fix(dashboards): enforce entity requiredFeatures in WidgetDataService (6350) — by pkarw · merged 2026-12-22 · CI + smoke only

**eudr** (4)

- #13790 fix(eudr): preserve filed evidence and align submission checks and reports (13789) — by haxiorz · merged 2026-12-22 · Must test
- #14597 fix(auth): deny out-of-scope home organization fallback across inline routes (13898) — by pkarw · merged 2026-12-28 · Must test
- #13302 fix(eudr): run large plot GeoJSON imports as a background job (11212) — by pkarw · merged 2026-12-21 · Must test
- #14168 fix(eudr): protect draft edits and streamline evidence, risk and reporting workflows (14167) — by haxiorz · merged 2026-12-24 · Must test

**scripts** (5)

- #13862 fix(ci): skip allowlisted commits before fetching files in enterprise guard (13090) — by pkarw · merged 2026-12-22 · CI + smoke only
- #12777 ci: block non-core-team additions to core modules in the enterprise guard — by patzick · merged 2026-12-17 · Must test
- #14016 feat(tooling): prepare oldest merge-queue PRs for manager handoff — by pkarw · merged 2026-12-22 · CI + smoke only
- #13002 ci: fix the signup consent and contribution guard checks — by pkarw · merged 2026-12-17 · CI + smoke only
- #14169 test(cli): raise module-facts markdown budgets to the current module set — by patzick · merged 2026-12-23 · CI + smoke only

**scheduler** (7)

- #14038 build(deps): bump cron-parser from 5.6.2 to 5.10.1 — by dependabot · merged 2026-12-22 · CI + smoke only
- #13407 fix(scheduler): run CRUD side effects for SchedulerService writes (11504) — by adeptofvoltron · merged 2026-12-20 · CI + smoke only
- #14173 fix(scheduler): bound cron expression length and list complexity (13917) — by pkarw · merged 2026-12-23 · CI + smoke only
- #14175 fix(scheduler): show organization-scoped schedules under All organizations (14172) — by kmrosiek · merged 2026-12-24 · Must test
- #14176 fix(scheduler): resolve organization scope on single-schedule routes (5385) — by kmrosiek · merged 2026-12-26 · Must test
- #14487 fix(scheduler): require all-organization access for tenant-wide schedule mutations (13945) — by pkarw · merged 2026-12-27 · CI + smoke only
- #12653 test(scheduler,search): add QD-01..QD-09 integration coverage for execution details, incident conflicts, and scoped fulltext cancel — by pkarw · merged 2026-12-15 · CI + smoke only

**channel_discord** (4)

- #14065 fix(communicationchannels): reserve channel system address and isolate technical senders (13873) — by pkarw · merged 2026-12-23 · Must test
- #14422 fix(communications): preserve scheduled recipients, inbox progress and notification delivery (14418) — by haxiorz · merged 2026-12-27 · Must test
- #13606 fix(channel-discord): verify reviewer can read inbound message before filing AI proposal — by pkarw · merged 2026-12-22 · CI + smoke only
- #14349 fix(cache): bind worker cache tenant context across background entrypoints (14346) — by kmrosiek · merged 2026-12-28 · CI + smoke only

**example_customers_sync** (2)

- #14073 fix(commands): add gated durable recovery with fenced retirement — by pkarw · merged 2026-12-23 · Must test
- #13751 fix(i18n): restore stripped Polish and Spanish diacritics (5497) — by pkarw · merged 2026-12-22 · CI + smoke only

**package.json** (1)

- #14107 feat(security): enforce typed module API route authentication (1518) — by pkarw · merged 2026-12-23 · Must test

**assisted_selling** (5)

- #14164 fix(directory): narrow selected-organization scope to feature-granted organizations (13872) — by pkarw · merged 2026-12-24 · Must test
- #14190 feat(assistedselling): buyer thread routes bound to the cart token — by adeptofvoltron · merged 2026-12-26 · Must test
- #13130 feat(assistedselling): conversation data model and staff thread open/list — by adeptofvoltron · merged 2026-12-18 · Must test
- #13853 feat(assistedselling): thread detail, join, leave, assign and staff messages — by adeptofvoltron · merged 2026-12-22 · CI + smoke only
- #14180 fix(assistedselling): return localized 2000-character limit error for oversized messages — by pkarw · merged 2026-12-24 · CI + smoke only

**privacy** (1)

- #14219 fix(privacy): replace colons in privacy BullMQ queue names (14213) — by kmrosiek · merged 2026-12-26 · Must test

**.devcontainer** (1)

- #14316 feat(ai-assistant): remove OpenCode runtime and legacy Command Palette — by kmrosiek · merged 2026-12-28 · Must test

**tillio** (1)

- #11003 fix(tillio): reserve pool capacity for locked operations (8129) — by open-mercato-maintenance · merged 2026-12-14 · Covered by automatic QA

**turbo.json** (1)

- #12031 fix(ai-assistant): forward the MCP dev key through Turbo — by open-mercato-maintenance · merged 2026-12-14 · CI + smoke only

**configs** (4)

- #12671 fix(agentorchestrator): make settings writes atomic and version-check undo (12667) — by kmrosiek · merged 2026-12-15 · Must test
- #14130 refactor(configs,ui,upgrade-actions): remove deprecated legacy upgrade-actions bridges — by kmrosiek · merged 2026-12-26 · Must test
- #14305 fix(configs): stop cache statistics from returning raw cache keys of other organizations — by pkarw · merged 2026-12-26 · CI + smoke only
- #13374 fix(configs): keep queue status labels unclipped, tables contained, and explain local n/a timings — by pkarw · merged 2026-12-19 · Must test

**notifications** (5)

- #12672 feat(agentorchestrator): add trace review acknowledgement for needs-review and not-applicable queues — by kmrosiek · merged 2026-12-16 · Must test
- #12962 fix(notifications): suppress repeat delivery on grouped refresh — by open-mercato-maintenance · merged 2026-12-17 · Covered by automatic QA
- #14225 fix(notifications): batch preference reads and exclude delivery events from triggers (14216) — by kmrosiek · merged 2026-12-26 · Must test
- #13325 fix(notifications): honor scoped notification service overrides (11209) — by pkarw · merged 2026-12-22 · Must test
- #14306 fix(notifications): stop notifying deactivated staff accounts (13980) — by pkarw · merged 2026-12-26 · Must test

**cache** (1)

- #12929 fix(cache): harden persistent record sealing (12846, 12847) — by open-mercato-maintenance · merged 2026-12-17 · Must test

**portal** (1)

- #13118 fix(portal): translate permissions and reject unknown organization login — by open-mercato-maintenance · merged 2026-12-18 · Must test

**channel_ms365** (2)

- #13190 fix(channelms365): bound the raw bytes one inbound sync call holds — by pat-lewczuk · merged 2026-12-22 · Must test
- #14129 refactor(core,telemetry): remove past-due and 0.12.0-eligible deprecated bridges — by kmrosiek · merged 2026-12-23 · Must test

**record_locks** (1)

- #13344 fix(recordlocks): authorize and deep-link time-entry conflict notifications (8236) — by pkarw · merged 2026-12-21 · Must test

**assisted-selling** (1)

- #13367 feat(assistedselling): retention, erasure and idle-close for selling conversations — by adeptofvoltron · merged 2026-12-20 · Must test

**currencies** (1)

- #13501 fix(recordlocks): restore authorized CRM notification fields (13499) — by pkarw · merged 2026-12-21 · Must test

**customer_groups** (4)

- #13535 feat(customergroups): let modules add sections to customer credit panels — by pkarw · merged 2026-12-21 · Must test
- #14037 feat(customergroups): expose CrudForm extension host on Commercial terms form — by pkarw · merged 2026-12-23 · Must test
- #14026 perf(customergroups): resolve the portal approval audience once per company per expiry tick — by adeptofvoltron · merged 2026-12-23 · Must test
- #13727 fix(customer-groups): format inherited decimal terms hints with locale separator — by pkarw · merged 2026-12-22 · Spot check

**integrations** (2)

- #13745 fix(integrations): validate credential fields against schema on save (5815) — by pkarw · merged 2026-12-23 · Spot check
- #14411 fix(paymentgateways): isolate webhook rate-limit buckets without a trusted proxy (13897) — by pkarw · merged 2026-12-27 · Must test

**gateway-stripe** (1)

- #14110 fix(gateway-stripe): use Stripe minor-unit factors for 3-decimal currencies and UGX (13923) — by pkarw · merged 2026-12-23 · Must test

**channel_ses** (2)

- #14188 fix(channelses): restrict SES to tenant scope, require server identity opt-in, and budget test-send (13915) — by pkarw · merged 2026-12-28 · Must test
- #13185 fix(channel-smtp,channel-ses): sanitize from, replyTo and subject header values — by pat-lewczuk · merged 2026-12-22 · Covered by automatic QA

**channel_resend** (1)

- #14203 fix(communicationchannels): enforce external email budget on channel test-send (13919) — by pkarw · merged 2026-12-26 · CI + smoke only

**sync_akeneo** (1)

- #14205 fix(syncakeneo): require catalog.products.manage and authorized org scope (13900) — by pkarw · merged 2026-12-24 · CI + smoke only

**content** (1)

- #14221 fix(security): enforce operator authorization on undo and redo (13903) — by pkarw · merged 2026-12-24 · CI + smoke only

**onboarding** (3)

- #14251 fix(onboarding): set password and confirm details on email verification (13918) — by pkarw · merged 2026-12-26 · Must test
- #14507 fix(onboarding): stop erasure preview from revealing accounts in other tenants — by pkarw · merged 2026-12-27 · Must test
- #14525 fix(onboarding): prevent anonymous free text and links in outbound onboarding emails (13976) — by pkarw · merged 2026-12-29 · Must test

**enterprise-storage-cloudflare-r2** (1)

- #14414 fix(storages3): restrict operator AWS identity and bucket overrides on partitions — by pkarw · merged 2026-12-26 · Must test

**enterprise-storage-azure-blob** (1)

- #14731 fix(storageazureblob): restrict operator container overrides on partitions (14665) — by pkarw · merged 2026-12-29 · Must test

**ai-assistant** (1)

- #14757 fix(ai-assistant): resolve AI models by most-specific precedence — by kmrosiek · merged 2026-12-29 · Must test

**gateway_stripe** (1)

- #14420 fix(gatewaystripe): refuse empty webhook secret on save, health check, and verification — by pkarw · merged 2026-12-26 · Must test

**ecommerce** (1)

- #14501 fix(ecommerce): restrict anonymous storefront search to public product fields — by pkarw · merged 2026-12-29 · Must test

**scheduler-provider-local** (1)

- #12867 fix(scheduler): read postgres and local trigger provider versions from package.json — by kmrosiek · merged 2026-12-16 · CI + smoke only

**wms_sales** (1)

- #13062 fix(wmssales): reject reservation re-runs for cancelled fulfillment (12928) — by open-mercato-maintenance · merged 2026-12-18 · CI + smoke only

**web-research** (2)

- #13274 fix(web-research): bound content frame matching (13230) — by open-mercato-maintenance · merged 2026-12-19 · Covered by automatic QA
- #13231 fix(web-research): bound decodeEntities terminator search to the reference window — by pat-lewczuk · merged 2026-12-22 · Covered by automatic QA

**jest.config.cjs** (1)

- #13787 fix(deps): bump parse5 to 8.1.1 (CVE-2026-133245) — by pkarw · merged 2026-12-22 · CI + smoke only

**search-token-provider-postgres** (1)

- #14080 fix(search-token-provider-postgres): use bitor bitmask in searchRankedCandidates (14078) — by kmrosiek · merged 2026-12-26 · CI + smoke only

**create-app** (5)

- #6913 fix(create-app): stop linking .github/skills for GitHub Copilot — by siphochris · merged 2026-12-16 · Must test
- #13027 fix(ci): restore standalone harness parity and budgets — by pkarw · merged 2026-12-17 · CI + smoke only
- #13860 docs(upgrade): add 0.10.0 → 0.11.0 upgrade companions — by open-mercato-assistant · merged 2026-12-22 · CI + smoke only
- #11159 fix(create-app): ignore the Playwright report in the template ESLint config — by duldul · merged 2026-12-17 · CI + smoke only
- #13587 feat(create-app): enable ESLint core correctness rules in the app lint config — by adeptofvoltron · merged 2026-12-22 · CI + smoke only

**dictionaries** (2)

- #13036 fix(dictionaries): show why an entry write was rejected — by pkarw · merged 2026-12-17 · Spot check
- #14033 fix(dictionaries): surface duplicate-key error under the Key field (9271) — by pkarw · merged 2026-12-23 · Must test

**translations** (1)

- #13628 fix(translations): fit the Translate dialog on narrow screens and label its inputs — by pkarw · merged 2026-12-21 · Must test

**database_usage** (1)

- #14351 fix(databaseusage): prefer reltuples over partial nlivetup when unanalyzed (14350) — by kmrosiek · merged 2026-12-28 · Covered by automatic QA

**enterprise-rate-limit-vercel-firewall** (1)

- #13624 fix(enterprise): load Vercel Firewall registration cleanly in native Node ESM — by kmrosiek · merged 2026-12-22 · CI + smoke only

**yarn.lock** (2)

- #13767 fix(deps): bump probe-image-size to 7.5.0 (CVE-2026-134164) — by pkarw · merged 2026-12-22 · CI + smoke only
- #14039 build(deps): bump postcss-selector-parser from 6.1.5 to 6.1.6 — by dependabot · merged 2026-12-23 · CI + smoke only

**.yarnrc.yml** (2)

- #14724 fix(deps): patch node-forge hostname verification (GHSA-9qhm-wq3j-j774) — by pkarw · merged 2026-12-29 · Must test
- #13590 fix(security): tighten github-actions cooldown guard and document npmMinimalAgeGate pointer (5638) — by pkarw · merged 2026-12-22 · CI + smoke only

- Excluded #12608: earlier batch 2026-12-14 (squash 02bb51d22f, record and checklist only); its PRs were tested there

</details>

## 🚀 Lifecycle

- **One QA pass** on this batch. Blockers become issues and a comment here mentioning @patzick.
- **Fix forward:** only the stabilizer pushes fix commits onto `stabilize/qa-2026-12-30`. No PR — source or fix — is ever merged into this branch.
- **Green tag:** after a STABLE verdict on a head with a green full suite, tag that head `green/2026-12-30` and push the tag. Never skip it: the next batch's range starts there.
- **Merge back** into `main` with a merge commit only, pinned to the tagged head (after a merge-back conflict: to the resolved head once its full suite is green). Never squash, never rebase.
