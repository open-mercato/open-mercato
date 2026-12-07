# Gated Integration Tests

Some integration specs require a provider key, a non-default app mode, or a disposable identity
provider. Standard CI enables the enterprise agents module, while the other prerequisites below
require an explicit test run. Check the report for skipped cases.
Exception: the MS365 contacts rows whose Needs column says CI or the ephemeral runner provides the setting
(the test seam, managed workers and encryption) are covered by CI; those rows matter only for an
app you start yourself.

**When you change a path in the "Run when you change" column, run that group locally before you
push and report the pass/skip counts in the PR.** A run where the specs skipped does not count as
a run.

## How to run

The ephemeral runner passes its own environment to the app it starts, so set the variables on
the command line:

```bash
OM_MCP_MUTATION_MODE=approval yarn test:integration:ephemeral TC-AI-MCP-APPROVAL
```

Each mode needs its own app start: the app reads these variables once, at boot. Provider keys are
read from `apps/mercato/.env` like in `yarn dev`. In a fresh worktree, copy that file in first, and
never print or commit its values.

Check the Playwright report for `skipped`. Each spec states its skip reason, for example
`requires the app server to run with OM_MCP_MUTATION_MODE=approval`.

## Groups

| Group | Needs | Specs | Run when you change |
|-------|-------|-------|---------------------|
| MCP deny mode | `OM_MCP_MUTATION_MODE=deny`. No key | `ai_assistant` TC-AI-MCP-MUTATION-013 | `ai_assistant/lib/{tool-executor,mcp-exposure,http-server}.ts`, `ai_assistant/api/tools/execute/**` |
| MCP approval mode | `OM_MCP_MUTATION_MODE=approval`. No key | `ai_assistant` TC-AI-MCP-APPROVAL-015, -017 | The deny-mode paths, plus `ai_assistant/lib/pending-action*`, `ai_assistant/api/ai/actions/**`, the Pending AI actions page |
| Real agent runs | A working provider key (e.g. `OPENAI_API_KEY`, optionally `OM_AI_PROVIDER`/`OM_AI_MODEL`) | `agent_orchestrator` specs that call `hasConfiguredLlmProvider` (`__integration__/helpers/llmProvider.ts`): TRACE-004/005/006, ACC-005/013/014, INT-004/005/006, NAV-001/006, HONESTY-002, NATIVE-OUTPUT-001, RUN-CALLSETTINGS-001, EVAL-SET-002, TC-AO-MCP-DISPATCH-001 | `agent_orchestrator/lib/{runtime,trace}/**`, run/trace API routes, `ai_assistant/lib/{agent-runtime,model-factory}.ts`, MCP agent tools |
| AI assistant live runs | A working provider key. The remaining cases in these specs can run without one | `ai_assistant` TC-AI-RUN-TRACE-015/016 and TC-AI-CITATIONS-020 (live cases) | Chat and run-object APIs, conversation run recording, chat citations and search tool integration |
| AI assistant metadata capture | A working provider key and `OM_AI_RUN_TRACE_CAPTURE=metadata` in the app and Playwright runner | `ai_assistant` TC-AI-RUN-TRACE-018 (live recorder case) | AI assistant run trace capture and recording |
| Agent-token door | `OM_AGENT_API_ENABLED=true`, plus a key for the successful-run case | `agent_orchestrator` TC-AGENT-ACC-003 (enabled-door branch), TC-AGENT-ACC-010 | `agent_orchestrator/api/agent-api/**`, agent token auth |
| Agent-tool rate limit | App and Playwright process both with `OM_TEST_RATE_LIMIT_MODE=enabled` and `RATE_LIMIT_AI_AGENT_TOOL_POINTS` between 1 and 3, `OM_ENABLE_ENTERPRISE_MODULES=true`, `OM_ENABLE_ENTERPRISE_MODULES_AGENTS=true` | `ai_assistant` TC-AI-MCP-RATE-LIMIT-018 | `ai_assistant/lib/{agent-tool-rate-limit,tool-executor}.ts` |
| Trace content capture | Key + `OM_AGENT_TRACE_CONTENT_MAX=full` (the default) + S3 trace storage (`storage-s3` with tenant credentials; the attachments S3 specs TC-ATT-004..007 use `OM_ENABLE_STORAGE_S3` + LocalStack); without storage the run case skips | TRACE-006 | `agent_orchestrator/lib/trace/**` |
| OTel export | `OM_AGENT_OTEL_EXPORT=on`, `OM_AGENT_OTEL_EXPORT_ENDPOINT=http://127.0.0.1:4319/v1/traces`, `OM_AGENT_OTEL_EXPORT_DELAY_MS=0`, and for OTEL-002 also `OM_AGENT_OTEL_TRACE_URL_TEMPLATE='http://127.0.0.1:16686/trace/{traceId}'`. Port 4319 free; the spec starts its own receiver. The Playwright process needs the app's `JWT_SECRET` and `DATABASE_URL` (the ephemeral runner provides both) | `agent_orchestrator` TC-AGENT-OTEL-001/002 | `agent_orchestrator/lib/trace/otel/**`, `agent_orchestrator/api/otel-export/**` |
| OTel content export | OTel export + `OM_AGENT_OTEL_EXPORT_CONTENT=allow`. No key: runs are seeded through signed ingest | TC-AGENT-OTEL-003 | The OTel export paths, plus content redaction |
| OTel tenant endpoints | OTel export + `OM_AGENT_OTEL_EXPORT_TENANT_ENDPOINTS=allow`, `OM_AGENT_OTEL_EXPORT_PRIVATE_HOSTS=127.0.0.1` | TC-AGENT-OTEL-004 | The OTel export paths, plus endpoint validation |
| Decision-model fixture | `OM_DECISION_PROVIDER=fixture`, `OM_DECISION_MODEL=fixture`, `OM_DECISION_FIXTURE_ENABLED=1` (discovery skips the folder otherwise). The fixture adapter is refused in production | `catalog/__integration__/ai-categorization/` TC-CAT-043, -048, -049, -050 | `ai_assistant/lib/decision-model-*.ts`, catalog AI categorization |
| MS365 contacts test seam | `OM_ENABLE_TEST_CHANNEL_SEEDING=true`. The ephemeral runner and CI set it; it matters only for an app you start yourself | `channel_ms365` TC-CHANNEL-MS365-007 to -013, except the TC-CHANNEL-MS365-010 rate-limit case, which needs no seam | `channel_ms365/api/test-seed/**`, `channel_ms365/api/contacts/**`, `channel_ms365/lib/contacts-*.ts`, `channel_ms365/lib/contact-*.ts`, `communication_channels/lib/{channel-credentials,credential-refresh,connect-channel}.ts` |
| MS365 contacts import rate limit | App and Playwright process both with `OM_TEST_MODE=1` and `OM_TEST_RATE_LIMIT_MODE=enabled`; optionally `RATE_LIMIT_CHANNEL_MS365_CONTACTS_IMPORT_POINTS` (default 10) in both | `channel_ms365` TC-CHANNEL-MS365-010 (rate-limit case) | `channel_ms365/api/contacts/imports/route.ts`, `channel_ms365/lib/contacts-route-support.ts` |
| MS365 contacts import without workers | App and Playwright process both with `AUTO_SPAWN_WORKERS=false` (the ephemeral runner defaults to `true`) and `OM_ENABLE_TEST_CHANNEL_SEEDING=true` (the drained worker runs with the Playwright process environment and reads the seam there); the specs drain `channel-ms365-contacts-import` themselves | `channel_ms365` TC-CHANNEL-MS365-010 (permission_revoked case), TC-CHANNEL-MS365-012 (queued import case) | `channel_ms365/workers/contacts-import.ts`, `channel_ms365/lib/contacts-import-runner.ts`, `channel_ms365/api/contacts/imports/**`, the contacts import page |
| MS365 contacts import with managed workers | `AUTO_SPAWN_WORKERS` unset or `true` in the app and the Playwright process (the ephemeral runner default) | `channel_ms365` TC-CHANNEL-MS365-010 (cross-user in-worker purge case) | `channel_ms365/lib/contact-import-{reconciliation,store}.ts`, `channel_ms365/workers/contacts-import.ts` |
| MS365 contacts import encryption | `TENANT_DATA_ENCRYPTION` on (the default) in the app and the Playwright process. The spec seeds an organization-scoped `channel_ms365:ms365_contact_import` map for its sandbox organization and removes it in teardown. With encryption off the case passes and only records an `encryption` annotation, so check the report | `channel_ms365` TC-CHANNEL-MS365-009 | `channel_ms365/encryption.ts`, `channel_ms365/lib/contact-import-store.ts` |
| Real OIDC, MFA and SCIM sign-in | Run `bash packages/enterprise/src/modules/sso/__integration__/helpers/run-keycloak-tests.sh` from the repository root. In a fresh checkout, run `yarn install`, `yarn build:packages`, `yarn generate`, then `yarn build:packages` before the launcher. Requires Docker, OpenSSL, curl, Chromium and NSS `certutil`. The launcher starts a loopback HTTPS Keycloak with temporary CA trust and a fresh ephemeral app. | `sso` TC-SSO-UI-002 | OIDC callback and assurance, staff MFA verification, SCIM deactivation, configured staff autologin |

The exact variables for each spec are in its header comment. Read it when this table and the spec
disagree, then fix the table.

## Not gated

- `ai_assistant` TC-AI-ATTACHMENT-OWNER-008 and `warranty_claims` TC-WARRANTY-ATTACH-OWNER-002 use
  `__integration__/helpers/fakeLlmServer.ts`. The fake model works only for code the spec runs in
  its own process, not for the running app.
- `ai_assistant` TC-AI-MCP-SERVER-019 and TC-AI-ATTACHMENT-OWNER-MCP-001 start a real
  `mcp:serve-http` through `__integration__/helpers/mcpHttpServer.ts` and need no key.

## Adding a gated spec

Follow `.ai/qa/AGENTS.md` → integration metadata: gate on the app's real state (an HTTP probe like
`hasConfiguredLlmProvider`), skip with a reason that names the missing setting, and add a row here
in the same PR.
