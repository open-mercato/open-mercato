# Gated Integration Tests

Some integration specs require a provider key, a non-default app mode, or a disposable identity
provider. Standard CI enables the enterprise agents module, while the other prerequisites below
require an explicit test run. Check the report for skipped cases.

**When you change a path in the "Run when you change" column, run that group locally before you
push and report the pass/skip counts in the PR.** A run where the specs skipped does not count as
a run.

## How to run

The ephemeral runner passes its own environment to the app it starts, so set the variables on
the command line:

```bash
OM_MCP_MUTATION_MODE=deny yarn test:integration:ephemeral TC-AI-MCP-MUTATION-013
```

Each mode needs its own app start: the app reads these variables once, at boot. Provider keys are
read from `apps/mercato/.env` like in `yarn dev`. In a fresh worktree, copy that file in first, and
never print or commit its values.

Check the Playwright report for `skipped`. Each spec states its skip reason, for example
`requires the app server to run with OM_MCP_MUTATION_MODE=deny`.

## Exclusive key rotation

Run `TC-ENC-KEY-003` against a disposable single-web-process app. The CLI opens an
instance-wide maintenance window and checks that the registered writer drains.

```bash
maintenance_state=$(mktemp -d)
OM_INTEGRATION_MAINTENANCE_EXCLUSIVE=1 OM_MAINTENANCE_STORE=file \
  OM_MAINTENANCE_STATE_DIR="$maintenance_state" OM_MAINTENANCE_EXPECTED_PROCESSES=web=1 \
  OM_ENABLE_ENTERPRISE_MODULES=true OM_INTEGRATION_SPECS=TC-ENC-KEY-003 \
  yarn test:integration:ephemeral --screenshots --no-reuse-env
```

## Groups

| Group | Needs | Specs | Run when you change |
|-------|-------|-------|---------------------|
| Password verification serving process and first browser login | Owned ephemeral runner with explicit `OM_INTEGRATION_TEST=true` / `DATABASE_URL`; `auth`, `customer_accounts`, `dashboards` enabled; parent `OM_PASSWORD_VERIFY_SCHEDULE` unset for the bare case. The spec creates its synthetic profiles and opts in its isolated process; unsupported non-ephemeral runs skip through the supported helper. | `auth` TC-AUTH-11489-serving-schedule (includes TC-AUTH-11462 scheduled/bare browser cases). Run `env -u OM_PASSWORD_VERIFY_SCHEDULE yarn test:integration:ephemeral TC-AUTH-11489-serving-schedule` only under an eligible allocation. | Shared password hashing/schedule/admission, app/template instrumentation and DI overrides, staff/portal login or first-login migration, browser sign-in. Historical exact receipts are in the password-hashing spec; later sources need independent execution. |
| MCP deny mode | `OM_MCP_MUTATION_MODE=deny`. No key | `ai_assistant` TC-AI-MCP-MUTATION-013 | `ai_assistant/lib/{tool-executor,mcp-exposure,http-server}.ts`, `ai_assistant/api/tools/execute/**` |
| MCP direct mode (opt-in) | `OM_MCP_MUTATION_MODE=direct` when testing direct-mode behaviour against the production ephemeral app server (no spec currently gates on `direct`; `TC-AI-ATTACHMENT-OWNER-TRANSFER-001` passes `--mutation-mode direct` to its own `mcp:serve-http` process) | — (run `TC-AI-MCP` under `OM_MCP_MUTATION_MODE=direct` when changing direct-mode code paths) | `ai_assistant/lib/{tool-executor,mcp-exposure,http-server}.ts` |
| Real agent runs | A working provider key (e.g. `OPENAI_API_KEY`, optionally `OM_AI_PROVIDER`/`OM_AI_MODEL`) | `agent_orchestrator` specs that call `hasConfiguredLlmProvider` (`__integration__/helpers/llmProvider.ts`): TRACE-004/005/006, ACC-005/013/014, ATT-001 (Tier 3 live-provider cases), INT-004/005/006, NAV-001/006, HONESTY-002, NATIVE-OUTPUT-001, RUN-CALLSETTINGS-001, EVAL-SET-002, TC-AO-MCP-DISPATCH-001 | `agent_orchestrator/lib/{runtime,trace}/**`, run/trace API routes, `ai_assistant/lib/{agent-runtime,model-factory}.ts`, MCP agent tools |
| AI assistant live runs | A working provider key. The remaining cases in these specs can run without one | `ai_assistant` TC-AI-RUN-TRACE-015/016 and TC-AI-CITATIONS-020 (live cases) | Chat and run-object APIs, conversation run recording, chat citations and search tool integration |
| AI assistant metadata capture | A working provider key and `OM_AI_RUN_TRACE_CAPTURE=metadata` in the app and Playwright runner | `ai_assistant` TC-AI-RUN-TRACE-018 (live recorder case) | AI assistant run trace capture and recording |
| Agent-token door | `OM_AGENT_API_ENABLED=true`, plus a key for the successful-run case | `agent_orchestrator` TC-AGENT-ACC-003 (enabled-door branch), TC-AGENT-ACC-010, TC-AGENT-ATT-001 (Tier 2 isolated `/agent-api` door cases) | `agent_orchestrator/api/agent-api/**`, agent token auth |
| Agent-tool rate limit | App and Playwright process both with `OM_TEST_RATE_LIMIT_MODE=enabled` and `RATE_LIMIT_AI_AGENT_TOOL_POINTS` between 1 and 3, `OM_ENABLE_ENTERPRISE_MODULES=true`, `OM_ENABLE_ENTERPRISE_MODULES_AGENTS=true` | `ai_assistant` TC-AI-MCP-RATE-LIMIT-018 | `ai_assistant/lib/{agent-tool-rate-limit,tool-executor}.ts` |
| Trace content capture | Key + `OM_AGENT_TRACE_CONTENT_MAX=full` (the default) + S3 trace storage (`storage-s3` with tenant credentials; the attachments S3 specs TC-ATT-004..007 use `OM_ENABLE_STORAGE_S3` + LocalStack); without storage the run case skips | TRACE-006 | `agent_orchestrator/lib/trace/**` |
| OTel export | `OM_AGENT_OTEL_EXPORT=on`, `OM_AGENT_OTEL_EXPORT_ENDPOINT=http://127.0.0.1:4319/v1/traces`, `OM_AGENT_OTEL_EXPORT_DELAY_MS=0`, and for OTEL-002 also `OM_AGENT_OTEL_TRACE_URL_TEMPLATE='http://127.0.0.1:16686/trace/{traceId}'`. Port 4319 free; the spec starts its own receiver. The Playwright process needs the app's `JWT_SECRET` and `DATABASE_URL` (the ephemeral runner provides both) | `agent_orchestrator` TC-AGENT-OTEL-001/002 | `agent_orchestrator/lib/trace/otel/**`, `agent_orchestrator/api/otel-export/**` |
| OTel content export | OTel export + `OM_AGENT_OTEL_EXPORT_CONTENT=allow`. No key: runs are seeded through signed ingest | TC-AGENT-OTEL-003 | The OTel export paths, plus content redaction |
| OTel tenant endpoints | OTel export + `OM_AGENT_OTEL_EXPORT_TENANT_ENDPOINTS=allow`, `OM_AGENT_OTEL_EXPORT_PRIVATE_HOSTS=127.0.0.1` | TC-AGENT-OTEL-004 | The OTel export paths, plus endpoint validation |
| Web-search provider preview | App started with `OM_ENABLE_ENTERPRISE_MODULES=true`, `OM_ENABLE_ENTERPRISE_MODULES_AGENTS=true`, and `OM_WEB_SEARCH_ALLOW_PRIVATE_HOSTS=127.0.0.1`; app and Playwright share the loopback network. No vendor key: disposable receivers bind random loopback ports, and an isolated tenant disables other adapters and fallback. Run `OM_ENABLE_ENTERPRISE_MODULES=true OM_ENABLE_ENTERPRISE_MODULES_AGENTS=true OM_WEB_SEARCH_ALLOW_PRIVATE_HOSTS=127.0.0.1 yarn mercato test:integration TC-AGENT-WEBSEARCH-003`. The test checks the app's returned private-host allowance before creating fixtures. | TC-AGENT-WEBSEARCH-003 | `agent_orchestrator/api/web-search/preview`, settings UI, provider JSON byte limits and custom Firecrawl v1 fallback |
| Decision-model fixture | `OM_DECISION_PROVIDER=fixture`, `OM_DECISION_MODEL=fixture`, `OM_DECISION_FIXTURE_ENABLED=1` (discovery skips the folder otherwise). The fixture adapter is refused in production | `catalog/__integration__/ai-categorization/` TC-CAT-043, -048, -049, -050 | `ai_assistant/lib/decision-model-*.ts`, catalog AI categorization |
| Record access fixture provider | `OM_ENABLE_TEST_RECORD_ACCESS_FIXTURE=1` for the app and the Playwright process (folder `meta.ts` excludes the spec otherwise). No key. Registers the test-only `accessScopeQueryHook`/`accessScopeFieldHook` and `_access` enricher from `customers/lib/testing/recordAccessFixture.ts`; it governs deal rows only for users holding a `RAF-GOVERNED-*` role, and interaction rows only for users holding a `RAF-INTERACTIONS-*` role (readable when unauthored or self-authored) | `customers/__integration__/record-access/` TC-CRM-RAF-001, TC-CRM-12644-deal-stats-record-access, TC-CRM-7700-interaction-recency-record-access | `shared/lib/access/**`, the CRUD factory list/export/field paths, query engines, search access terms, customers deal detail/widget routes, customers interaction recency (`lib/interactionRecency*.ts`), `ui/backend/access/**` |
| Test mailbox seeding | `OM_ENABLE_TEST_CHANNEL_SEEDING=1` on the app (the spec probes `POST /api/communication_channels/test-seed`, which answers 404 when the flag is off, and skips). No key. Seeds personal mailboxes and their sharing state through `communication_channels/lib/test-seed.ts`. Unset by default; never set it in production. TC-CRM-EMAIL-SUM-006 also needs `OM_ENABLE_ENTERPRISE_MODULES=true` (`data_exit`) | `customers` TC-CRM-7700-interaction-recency-shared-mailbox, TC-CRM-EMAIL-004, TC-CRM-EMAIL-005, TC-CRM-EMAIL-SUM-001..007, TC-CRM-EMAIL-VISIBILITY-002, TC-CRM-EMAIL-VISIBILITY-003 | customers interaction recency (`lib/interactionRecency*.ts`, `lib/conversationShares.ts`, `lib/visibilityFilter.ts`), email thread summaries (`lib/emailThreadSummary*.ts`, `lib/personEmailThreads.ts`, `api/interactions/[id]/thread-summary`), `communication_channels` sharing and `lib/test-seed.ts` |
| Enterprise access scopes | `OM_ENABLE_ENTERPRISE_MODULES=true` and `OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES=true` for the app and the Playwright process (folder `meta.ts` excludes the specs otherwise). No key. `TC-ACCESS-SCOPES-003` writes `api_keys.session_user_id` through `DATABASE_URL` (the ephemeral runner provides it) | `access_scopes` TC-ACCESS-SCOPES-001..005 | `enterprise/src/modules/access_scopes/**`, `auth/services/rbacService.ts`, `directory/utils/organizationScope.ts`, `shared/lib/access/effectiveOrganization.ts`, the API dispatcher's organization checks |
| Enterprise access scopes restrictions | The enterprise access scopes variables plus `OM_ENABLE_TEST_ACCESS_SCOPES_FIXTURE=1` for `yarn generate`, the app and the Playwright process (enables the test-only `access_scope_fixtures` module and its migration; folder `meta.ts` excludes the specs otherwise). No key. TC-ACCESS-SCOPES-006 writes supplier rows through `DATABASE_URL` | `access_scopes` TC-ACCESS-SCOPES-006/007 | `enterprise/src/modules/access_scopes/**`, `enterprise/src/modules/access_scope_fixtures/**`, `shared/lib/access/**`, query engines, search access terms, catalog product and customers deal routes/commands, customers bulk deal workers |
| Enterprise access scopes relationships | The restrictions group variables (folder `meta.ts` in `access_scopes/__integration__/relationships/`). Each spec creates its own tenant through the superadmin and writes the tenant administrator ACL through `DATABASE_URL`. The SCIM case of TC-ACCESS-SCOPES-009 also needs `OM_ENABLE_ENTERPRISE_MODULES_SSO=true` (it skips otherwise; it activates SSO directly in SQL so no outbound HTTPS is required) | `access_scopes` TC-ACCESS-SCOPES-008..011 | `enterprise/src/modules/access_scopes/**` (relationship terms, visibility policies, reporting lines/caps, record assignments, admin widgets), `enterprise/src/modules/sso/services/scimService.ts`, staff team members, customers deal commands |
| Enterprise access scopes record sharing | The enterprise access scopes variables (folder `meta.ts` in `access_scopes/__integration__/sharing/`; no test fixture module needed). Each spec creates its own tenant through the superadmin (`helpers/relationshipTenant.ts`) and writes user ACLs through `DATABASE_URL`. TC-ACCESS-SCOPES-012 polls search indexing and the share notification (persistent subscriber) | `access_scopes` TC-ACCESS-SCOPES-012..014 | `enterprise/src/modules/access_scopes/**` (record shares, share terms, `/record-shares/grantees`, share dialog, keep-shares header, CRUD cache invalidation), customers deal and comment routes/commands, staff team members, notifications |
| Enterprise access scopes field access | The restrictions group variables (folder `meta.ts` in `access_scopes/__integration__/fields/`; the deal field binding comes from the test-only `access_scope_fixtures` module). Each spec creates its own tenant through the superadmin (`helpers/relationshipTenant.ts`) and writes user ACLs through `DATABASE_URL`. TC-ACCESS-SCOPES-015 polls search indexing. The reveal rate-limit case of TC-ACCESS-SCOPES-016 skips unless the app and Playwright run with `OM_TEST_RATE_LIMIT_MODE=enabled` | `access_scopes` TC-ACCESS-SCOPES-015..017 | `enterprise/src/modules/access_scopes/**` (field policies, field hook, write checks, action-log redactor, deal timeline masking, reveal endpoint, masked-value reveal action), `enterprise/src/modules/access_scope_fixtures/**`, `shared/lib/access/**`, `shared/lib/query/field-access.ts`, the CRUD factory list/export/write paths, `ui/backend/access/**`, customers deal routes/commands and timeline, audit_logs action routes |
| Enterprise staff sign-in activity | Generate and start the app with `OM_ENABLE_ENTERPRISE_MODULES=true` and `OM_ENABLE_ENTERPRISE_MODULES_SECURITY=true`. Set `OM_AUTH_SIGN_IN_DURABLE_EVENTS=true` on the app and keep `OM_SECURITY_SIGN_IN_ACTIVITY=true` (default). Run the `events` queue worker with the security subscribers loaded. Use tenant encryption and the same `LOOKUP_HASH_PEPPER` on the app and worker. | `TC-SEC-016-sign-in-activity.spec.ts`, `TC-SEC-017-sign-in-scope.spec.ts` | `auth/api/login.ts`, `security/subscribers/sign-in-activity-*.ts`, `security/lib/record-sign-in-event.ts`, `security/api/{sign-ins,profile/sign-ins}/**` |
| OSS portal sign-in | App generated and started **without** `OM_ENABLE_ENTERPRISE_MODULES_SECURITY` (CI enables it, so CI skips). No key | `customer_accounts` TC-PORTAL-MFA-OSS-001 | `customer_accounts/api/{login,magic-link/verify,invitations/accept}.ts`, `customer_accounts/lib/{sessionIssuance,secondFactorGate,secondFactorGateConsult}.ts` |
| Existing-tenant purchase approval expiry | Register the `upgrade_actions` module in the app and run `UPGRADE_ACTIONS_ENABLED=true yarn test:integration:ephemeral TC-CGRP-039`. The spec checks the module inventory before using the upgrade API. | `customer_groups` TC-CGRP-039 | `customer_groups/upgrades/**`, `customer_groups/lib/scheduling.ts` |
| Existing-tenant checkout stock hold sweeps | Register the `upgrade_actions` module in the app and run `UPGRADE_ACTIONS_ENABLED=true yarn test:integration:ephemeral TC-AVAIL-008`. The spec checks the module inventory before using the upgrade API. | `availability` TC-AVAIL-008 | `availability/upgrades/**`, `availability/lib/scheduling.ts` |
| Existing-organization selling-conversation sweepers | Register the `upgrade_actions` module in the app and run `UPGRADE_ACTIONS_ENABLED=true yarn test:integration:ephemeral TC-ASSIST-005`. The spec checks the module inventory before using the upgrade API. | `assisted_selling` TC-ASSIST-005 | `assisted_selling/upgrades/**`, `assisted_selling/lib/scheduling.ts` |
| Real OIDC, MFA and SCIM sign-in | Run `bash packages/enterprise/src/modules/sso/__integration__/helpers/run-keycloak-tests.sh` from the repository root. In a fresh checkout, run `yarn install`, `yarn build:packages`, `yarn generate`, then `yarn build:packages` before the launcher. Requires Docker, OpenSSL, curl, Chromium and NSS `certutil`. The launcher starts a loopback HTTPS Keycloak with temporary CA trust and a fresh ephemeral app. | `sso` TC-SSO-UI-002 | OIDC callback and assurance, staff MFA verification, SCIM deactivation, configured staff autologin |

The exact variables for each spec are in its header comment. Read it when this table and the spec
disagree, then fix the table.

## Not gated

- `ai_assistant` TC-AI-MCP-APPROVAL-015 and TC-AI-MCP-APPROVAL-017 run in the default ephemeral
  lane because the ephemeral runner starts both the app and Playwright with `NODE_ENV=production`,
  where unset `OM_MCP_MUTATION_MODE` defaults to `approval`. They skip only when
  `OM_MCP_MUTATION_MODE` is explicitly overridden to `direct` or `deny`.
- `ai_assistant` TC-AI-ATTACHMENT-OWNER-008 and `warranty_claims` TC-WARRANTY-ATTACH-OWNER-002 use
  `__integration__/helpers/fakeLlmServer.ts`. The fake model works only for code the spec runs in
  its own process, not for the running app.
- `ai_assistant` TC-AI-MCP-SERVER-019, TC-AI-ATTACHMENT-OWNER-MCP-001, and
  TC-AI-ATTACHMENT-OWNER-TRANSFER-001 start a real `mcp:serve-http` through
  `__integration__/helpers/mcpHttpServer.ts` (with `--mutation-mode direct` for the transfer spec)
  and need no key.

## Adding a gated spec

Follow `.ai/qa/AGENTS.md` → integration metadata: gate on the app's real state (an HTTP probe like
`hasConfiguredLlmProvider`), skip with a reason that names the missing setting, and add a row here
in the same PR.

## GDPR deployment and edition lanes

Run these lanes on disposable environments. Use the spec's fixture keys and loopback storage, and capture screenshots only with synthetic data.

| Coverage | Run when you change | Required lane |
| --- | --- | --- |
| `TC-PRIVACY-013` tandem export and erasure | Subject coverage, exports, erasure, Forms, or optional owners | Enable Enterprise, SSO, security, agents, backups, supported official modules, and S3. Set `OM_PRIVACY_CLOSURE_REQUIRE_ALL_MODULES=true` and `OM_STORAGE_S3_ALLOW_INTERNAL_ENDPOINTS=true` for the opt-in loopback fixture. |
| `TC-PRIVACY-011` purge and storage acknowledgement | Tenant purge, restore interlock, S3, or search | Enable Enterprise and S3, set `OM_PRIVACY_PURGE_REQUIRE_S3=true` and `OM_STORAGE_S3_ALLOW_INTERNAL_ENDPOINTS=true`, and use disposable Meilisearch for full-text controls. |
| `TC-PRIVACY-AGENT-RETURN-001` scoped artifact streaming | Tenant return, agent artifact storage, or S3 | Enable Enterprise, Enterprise agents and S3 with `OM_STORAGE_S3_ALLOW_INTERNAL_ENDPOINTS=true`. |
| `TC-PRIVACY-016` schema residue | Erasure, encryption, or retained data | Run once with `TENANT_DATA_ENCRYPTION=yes` and once with `TENANT_DATA_ENCRYPTION=no`. Seed a disposable `OM_SEARCH_TOKEN_INSTANCE_KEY` for the encryption-off lane when search is enabled. |
| `TC-BACKUPS-ERASURE-REPLAY-001` isolated restore and replay | Backups, restore, or erasure evidence | Enable Enterprise and Enterprise backups and set `OM_BACKUPS_ERASURE_REPLAY_FIXTURE=1`. The spec provisions a disposable Docker database. |
| Public-only scaffold and Enterprise-disabled application | Scaffolding, app startup, or Enterprise GDPR activation | Verify a public scaffold without Enterprise packages and separately boot the application with `OM_ENABLE_ENTERPRISE_MODULES=false`. |

## GDPR WP4–6 closure

Use a disposable Enterprise integration deployment. In a release checkout, activate each supported
official module with `yarn official-modules add <suffix> --local`.
Use a revision whose schema and privacy declaration match the tandem fixture. Follow the
[official module setup](../docs/official-modules.md) for installing and regenerating the app.
Keep the app-owned `example` module enabled. TC-PRIVACY-013 exercises its customer-priority and
bulk-operation records through the same export and erasure flow as platform modules.

Run the three closure specs with tenant encryption enabled:

```bash
suite=packages/enterprise/src/modules/data_exit/__integration__
OM_INTEGRATION_SPECS="$suite/TC-PRIVACY-013.spec.ts,$suite/TC-PRIVACY-014.spec.ts,$suite/TC-PRIVACY-016.spec.ts" \
  OM_ENABLE_ENTERPRISE_MODULES=true OM_ENABLE_ENTERPRISE_MODULES_SSO=true \
  OM_ENABLE_ENTERPRISE_MODULES_SECURITY=true OM_ENABLE_ENTERPRISE_MODULES_AGENTS=true \
  OM_ENABLE_ENTERPRISE_MODULES_BACKUPS=true OM_ENABLE_STORAGE_S3=true \
  OM_STORAGE_S3_ALLOW_INTERNAL_ENDPOINTS=true OM_PRIVACY_CLOSURE_REQUIRE_ALL_MODULES=true \
  TENANT_DATA_ENCRYPTION=yes yarn test:integration:ephemeral --no-reuse-env
```

Confirm seven passes across the three spec files and zero skips. Repeat the residue lane on
a fresh disposable deployment with tenant encryption disabled:

```bash
OM_ENABLE_ENTERPRISE_MODULES=true TENANT_DATA_ENCRYPTION=no \
  OM_SEARCH_TOKEN_INSTANCE_KEY="$(openssl rand -hex 32)" \
  yarn test:integration:ephemeral TC-PRIVACY-016 --no-reuse-env
```

Confirm both residue cases pass. Run the existing platform and standalone coverage checks
from the repository root with workspace packages built:

```bash
(cd packages/core && yarn jest --runInBand --runTestsByPath src/__tests__/privacy-table-coverage.test.ts)
(cd apps/mercato && yarn jest --runInBand --runTestsByPath src/__tests__/privacy-coverage.test.ts)
yarn workspace create-mercato-app build
node --import tsx --test --test-timeout=120000 \
  --test-name-pattern='generated public scaffold ships|scaffolded src' \
  packages/create-app/src/lib/privacy-scaffold-acceptance.test.ts
```

The standalone acceptance test scaffolds a fresh app, checks generator discovery for the
app-owned declaration and an installed package’s runtime declaration, and exercises the shipped
zero-baseline coverage test. The live tandem run uses the repository reference app. Record any separate
live standalone deployment run in the release evidence.

Strict tandem mode requires the official checkout, at least one activated official module,
live registration, and a nonempty export and erasure fixture for every activated official
module. A missing checkout, missing package, missing live registration, or an activated
module without a fixture leaves closure open. A platform-only run with the strict flag
unset can still provide platform evidence. Record unavailable packages and untested
deployments separately from passing cases.
