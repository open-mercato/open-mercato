# Secret Protection & Encryption Hardening

Date: 2026-12-31
Status: Implemented

## Overview

Hardens secret handling, tenant encryption boundaries, log redaction, webhook and workflow credential management, deployment defaults, and enterprise data exports across the Open Mercato platform.

## Summary of Changes

1. **Encryption Input Boundary & AES-GCM v2 AAD Support**
   - Added `containsEncryptedPayloadShape` input guard (`@open-mercato/shared/lib/encryption/inputGuard`) enforced in the central API dispatcher (`POST`/`PUT`/`PATCH` decoded JSON, URL-encoded bodies, and multipart text fields) and `customer_accounts` display-name validator, returning HTTP `400` (`encrypted_payload_input_rejected`) when user input carries an internal AES-GCM ciphertext envelope.
   - Added `v2` AES-GCM envelope support with canonical AAD (`buildEncryptionAad`) binding ciphertext to `(keyId, entityId, field)`, opt-in for writes via `OM_ENCRYPTION_ENVELOPE_VERSION=v2` and verified on read for all `v2` envelopes while preserving `v1` decryption compatibility.
   - Removed automatic nested double-decryption unwrapping in `TenantDataEncryptionService.decryptFields` and `WidgetDataService`.

2. **Environment File & Deployment Hardening**
   - Updated root `.gitignore` and `packages/create-app/template/gitignore` to ignore `.env.*` (except `!.env.example` and `!.env.*.example`), covering `.env.production`, `.env.recovery`, and `.env.staging`.
   - Enforced Git tracking and ignore-file checks in `mercato deploy railway` (`resolveEnvFile` / `assertEnvFileSafeInGit`).
   - Added `readSecretEnv` (`@open-mercato/shared/lib/env/secretEnv`) supporting `*_FILE` secret-file injection for `TENANT_DATA_ENCRYPTION_FALLBACK_KEY`, `TENANT_DATA_ENCRYPTION_KEY`, `JWT_SECRET`, `AUTH_SECRET`, `AUTH_TOKEN_SECRET`, `AUTH_TOKEN_SECRET_PREVIOUS`, `NEXTAUTH_SECRET`, and `QUEUE_PAYLOAD_ENCRYPTION_KEY`.
   - Separated app-only HTTP/auth secrets (`JWT_SECRET`, `AUTH_SECRET`, `NEXTAUTH_SECRET`) and local developer tokens from Railway worker service variables while generating a fresh dedicated `AUTH_TOKEN_SECRET` (shared with workers, with bounded verification-time transition for legacy `AUTH_SECRET`/`NEXTAUTH_SECRET` hashes and `AUTH_TOKEN_SECRET_PREVIOUS`, never falling back to `JWT_SECRET`), and enabled `QUEUE_PAYLOAD_ENCRYPTION_KEY` + `QUEUE_PAYLOAD_ENCRYPTION_MODE=write` for Railway deploys.

3. **Encryption Rule Enforcement, Backfill & Search Index Scrubbing**
   - Made module-declared `defaultEncryptionMaps` an un-disableable runtime floor in `TenantDataEncryptionService` and `createEncryptionMapResolver` (`@open-mercato/search`), and locked module-declared fields and active state in `POST /api/entities/encryption` and `EncryptionManager`.
   - Added consolidated catch-up migration `Migration20261231120000_backfill_declared_encryption_maps.ts`, tenant upgrade action `entities.encrypt-legacy-secrets-and-reindex`, rate-limited plaintext-read warnings in `decryptFields`, and a blocking CI check (`yarn encryption:check-backfills`).
   - Hardened `filterIndexDocumentForStorage` and `buildIndexDocument` in `query_index` to recursively strip nested secret keys (`providerSettings`, `secretKey`, `secret_key`, etc.) and excluded secret-bearing entities from `entity_indexes`.

4. **Credentials Audit Logging & Module Trust Model**
   - Added structured `integrations.credentials.read` audit logging (integration, tenant, organization, user, caller, timestamp; never secret values) and `createScopedCredentialsService` allowlist wrapper in `packages/core/src/modules/integrations/lib/credentials-service.ts`.
   - Documented the in-process module trust model in `mercato module add` CLI output and docs.

5. **Workflows, Business Rules & Webhooks Secret Hardening**
   - Added `{{secret.<integrationId>.<field>}}` deferred runtime header resolution for `CALL_WEBHOOK` activities (preserved unexpanded across queue serialization) and rejected literal secret-bearing headers in workflow and business-rule validators.
   - Restricted initiator-scoped `CALL_API` activities (without explicit `grantedFeatures`) from invoking sensitive secret/credential/key/encryption/auth routes.
   - Added encryption maps for `workflows` (`workflow_instance`, `workflow_event`, `workflow_definition_draft`) and `business_rules` (`business_rule.{success_actions,failure_actions}`), and removed `workflows.instances.view` from default `employee` role features.
   - Made webhook `customHeaders` write-only for all callers (including `webhooks.secrets`), required re-entry of stored credential headers on any URL change, encrypted webhook `url`, `strategy_config`, `target_url`, and `error_message`, and moved list routes to decryption-aware queries.

6. **API Keys, Auth Events & Low-Severity Hardening**
   - Added default 90-day (max 365-day) expiry and required password confirmation (for password-authenticated accounts, with sudo token verification for passwordless accounts when Enterprise security is enabled) to `POST /api/ai_assistant/mcp-key` and `McpConfigDialog`.
   - Added `mercato api_keys list`, `revoke`, and `revoke-all` CLI commands.
   - Derived non-reversible UUIDv5-shaped `attemptId` (`deriveStaffSignInAttemptId`) for `auth.login.success` and Enterprise MFA/sign-in correlation, and omitted `sessionId` from `auth.login_token.exchanged`.
   - Rejected additional published repo dev/CI JWT/AUTH secrets and weak `TENANT_DATA_ENCRYPTION_FALLBACK_KEY` values in production, defaulted `next dev` bind host to `127.0.0.1` (overridable via `OM_DEV_HOSTNAME` / `OM_SERVER_HOSTNAME`), hashed verified `sudo_sessions.session_token` at rest, and gated `OtpEmailProvider` `OM_TEST_MODE` code exposure on `NODE_ENV !== 'production'`.

7. **Deep Log Redaction, Integration Destinations, Queue & Enterprise Plain Export**
   - Implemented deep case-insensitive key and inline token/URL-credential redaction (`@open-mercato/shared/lib/logger/redact`) across server (pino), console, pretty transports, and `integration_logs` writes (plus encrypted `integration_logs.message`).
   - Added Tillio environment-drift verification in `detachOperator`, blocked S3 partition endpoint/region overrides when using tenant integration credentials, added explicit `destination?: boolean` field support and expanded destination keys (`domain`, `shop`, `region`, `tenantId`, `issuer`, etc.), and masked unknown stored credential keys.
   - Defaulted `QUEUE_PAYLOAD_ENCRYPTION_MODE` to `'write'` whenever `QUEUE_PAYLOAD_ENCRYPTION_KEY` is configured, and documented it in `.env.example` and Compose files.
   - Applied allowlist projection (`gdprReturn`) and mandatory `archivePassword` to Enterprise `data_exit` `mode: 'plain'` exports, expanded `DENIED_COLUMNS`, pinned `mercato-readiness-scanner@0.2.2` in docs, and updated breach-response guidance.

## Migration & Backward Compatibility

- **Encryption envelopes**: Existing `v1` ciphertexts remain readable everywhere; `v2` AAD writes are opt-in via `OM_ENCRYPTION_ENVELOPE_VERSION=v2`.
- **Encryption map API (`POST /api/entities/encryption`)**: Disabling encryption or removing module-declared fields now returns HTTP `400`. Existing custom fields remain freely editable.
- **Webhook detail API (`GET /api/webhooks/[id]`) & updates (`PUT`)**: `customHeaders` values are now always masked (`••••••••`) for all callers, and changing `url` requires re-entering stored header values.
- **MCP API keys (`POST /api/ai_assistant/mcp-key`)**: Newly created keys now expire after 90 days by default (configurable up to 365 days via `ttlDays` / `expiresAt`). Existing keys are unaffected.
- **Enterprise Data Exit (`mode: 'plain'`)**: Plain exports now require `archivePassword` and apply module `gdprReturn` allowlist projections so secret-bearing columns are omitted.
- **Production startup checks**: Published dev/CI `JWT_SECRET`/`AUTH_SECRET` values and weak `TENANT_DATA_ENCRYPTION_FALLBACK_KEY` values now throw in `NODE_ENV=production`.
- **Auth events (`auth.login_token.exchanged`, `auth.login.success`)**: `sessionId` is removed from `auth.login_token.exchanged`, and `auth.login.success` `attemptId` is derived via `deriveStaffSignInAttemptId(sessionId)`. Enterprise MFA correlation is updated in lockstep.
- **Sudo sessions**: Newly verified sudo tokens are stored as SHA-256 hashes; `validateToken` accepts both hashed and legacy in-flight rows during rolling upgrades.
- **Workflows & Business Rules `CALL_WEBHOOK`**: Literal secret-bearing headers (such as `Authorization`) must migrate to `{{secret.<integrationId>.<field>}}`.

## Integration Coverage

- Unit and API tests cover AES-GCM v2 AAD, ciphertext input rejection, mandatory encryption maps, deep log redaction, credential audit logging & masking, Tillio drift guard, S3 endpoint lock, webhook write-only headers, workflow `{{secret.*}}` resolution and `CALL_API` secret-route guard, API key CLI and MCP key expiry, derived sign-in `attemptId`, Railway env gitignore/role separation, queue payload encryption defaults, and Data Exit plain-export allowlist & password enforcement.


## Correctness follow-up (2027-01-01)

- The input boundary validates decoded JSON values and URL-encoded values, rather than a fixed raw-text overlap. Multipart text fields are inspected throughout the stream with a 16 MiB aggregate text bound; file parts remain streaming and opaque. Empty forms and split MIME delimiters remain supported. JSON objects, arrays and strings sent with an opaque MIME type are validated at the transport boundary so native Request copies cannot skip validation; non-JSON binary bodies continue streaming. Malformed multipart bodies are rejected. The guarded NextRequest retains native cloning and receives the existing trusted authentication and effective-organization context.
- Maintenance repair inventories registered ORM metadata and resolved live/declared encryption maps, including fields outside the initial secret-table inventory. Tenant/organization-scoped compare-and-swap batches repair nested entity fields, configured custom values and index/custom documents, recompute lookup hashes, and preserve concurrent edits. Missing keys or unsupported nesting fail the action instead of silently recording success. Runtime request-time nested unwrapping remains removed.
- Stored CALL_WEBHOOK definitions are validated before interpolation. Their URL, body and ordinary-header values keep the existing frozen semantics. A queued legacy sensitive header is accepted only when the instance-pinned, scoped source activity and queued context prove the exact frozen value; missing or changed proof fails closed and requires requeue. New literal-secret authoring remains blocked, and secret references retain grant/destination checks.
- The MCP dialog exposes the additive optional component host `section:ai_assistant.mcp-key.sudo-challenge` with the established challenge/result contract. It cancels pending key issuance and rejects late callbacks. Provider-specific implementation and prerequisites are documented in the Enterprise step-up specification.

### Follow-up coverage

- `packages/core/src/api/__tests__/dispatcher-ciphertext-stream.test.ts`: decoded/long/chunked JSON, opaque-MIME/native-copy safety, valid/empty/split multipart, late metadata, cumulative text limits, cancellation/error handling and large binary streams.
- `packages/core/src/modules/entities/upgrades/__tests__/0.12.0-encrypt-legacy-secrets-and-reindex.test.ts`: metadata-based entity repair, CAS concurrency, missing keys, excessive nesting and idempotence. `packages/core/src/__tests__/rule-identifiers-and-encryption-migrations.pg.test.ts` exercises the real EntityManager, customer/hash/custom/document fields, tenant isolation and compact search-token storage; it runs automatically in the existing Docker-capable main CI test job, while timezone shards retain the explicit opt-in.
- Workflow executor, queue and worker tests exercise the real synchronous/enqueue/dispatch boundaries, frozen-value preservation, literal/mismatched-source refusal, and secret grant/destination checks.
- The existing MCP component tests exercise optional-provider delegation, unavailable verification, cancellation and stale completions. Enterprise provider/route coverage is listed in its step-up specification.

## Changelog

- 2027-01-01: Complete metadata-based nested-data repair, reuse the optional step-up provider flow, preserve verified stored/queued webhook template behavior, and validate decoded/streamed input with focused regressions. Hosted results remain recorded on PR #15124; this specification does not supply the pending named-human compatibility waiver.
- 2026-12-31: Specify secret protection and encryption hardening.
