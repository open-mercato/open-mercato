---
pr: 15124
surface: Secret protection & encryption contract hardening (entities encryption API, webhook customHeaders, workflow CALL_WEBHOOK/CALL_API, auth sign-in/exchange events, MCP API keys, Enterprise data_exit plain exports, production secret startup validation)
classification: STABLE
waiver_by: pending
spec: .ai/specs/2026-12-31-secret-protection-hardening.md
---

## Secret protection and encryption hardening (2026-12-31, #15124)

Retaining compatibility bridges for these surfaces would leave plaintext secrets exposed across encryption-map disablement, write-only webhook/integration headers, workflow secret exfiltration paths, live session identifiers in event payloads, unbounded API keys, unencrypted plain-mode exports, and weak/published production secrets.

Affected contract surfaces and migration guidance:

- **HTTP input boundary (`POST`/`PUT`/`PATCH`)**: Requests containing internal AES-GCM ciphertext envelopes (`iv:ct:tag:v1|v2`) now return HTTP `400` (`encrypted_payload_input_rejected`).
- **`POST /api/entities/encryption`**: Disabling encryption (`isActive: false`) or removing module-declared fields now returns HTTP `400`.
- **`GET /api/webhooks/[id]` & `PUT /api/webhooks/[id]`**: `customHeaders` values are always masked (`••••••••`) for all callers, and changing `url` requires re-entering stored credential headers.
- **Workflows & Business Rules `CALL_WEBHOOK` / `CALL_API`**: Literal secret-bearing webhook headers must migrate to `{{secret.<integrationId>.<field>}}` (with an explicit workflow definition grant and matching integration destination host). Initiator-scoped `CALL_API` calls to sensitive secret/credential/auth endpoints require explicit `grantedFeatures`.
- **Auth events**: `sessionId` is omitted from `auth.login_token.exchanged`, and `auth.login.success` `attemptId` is derived via `deriveStaffSignInAttemptId(sessionId)` (Enterprise MFA correlation updated in lockstep). `auth.logout` intentionally retains `sessionId` for backward compatibility because the session is revoked prior to event emission.
- **`POST /api/ai_assistant/mcp-key`**: Defaults to 90-day expiry (max 365 days) and requires password confirmation for password-authenticated users.
- **Enterprise `data_exit` (`mode: 'plain'`)**: Plain scope exports now require `archivePassword` and apply `gdprReturn` allowlist projections.
- **Queue payload encryption**: `QUEUE_PAYLOAD_ENCRYPTION_MODE` defaults to `write` when `QUEUE_PAYLOAD_ENCRYPTION_KEY` is configured; explicitly set `read-only` during rolling rollouts.
- **Production startup checks**: Published repo dev/CI JWT/AUTH secrets and weak `TENANT_DATA_ENCRYPTION_FALLBACK_KEY` values fail closed in `NODE_ENV=production`.

A named core team member's dated waiver of steps 1–3 remains pending in PR #15124. See the [upgrade notes](../unreleased/2026-12-31-secret-protection-hardening.md) and [spec migration details](../../.ai/specs/2026-12-31-secret-protection-hardening.md#migration--backward-compatibility).
