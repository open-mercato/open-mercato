# Execution plan — KMS-unavailable Phase 3b: raw writers through the encryption service

Source doc: .ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md (Phase 3, step 3b; D55 revised, D56)

## Goal

The three raw-KMS writers (integration credentials, OAuth grant saves, MCP session secrets) take their write key from the DI `tenantEncryptionService` (`requireWriteDek(tenantId, { secret: true })`, process-wide key maps) instead of a per-request `KmsService`, so a save during a Vault outage succeeds when the process holds the tenant's key. Key selection stays legacy (3c owns the strict resolver).

## Scope

- `integrations/lib/credentials-service.ts`: write resolver via the service; second parameter widened ADDITIVELY to `EncryptionMapCacheInvalidator & Partial<Pick<TenantDataEncryptionService, 'requireWriteDek'>>`; `EncryptionUnavailableError`/KMS throw → `CredentialsEncryptionUnavailableError`.
- `integrations/lib/oauth/pin-tenant-dek.ts` + `grant-service.ts`: pin split into a lazy write memo and read members; `inspect`, `getAccessToken`, status read gate on the `readCredentialRowLayered` outcome.
- `api_keys/services/apiKeyService.ts`: `encryptSessionSecret` via new optional `SessionSecretOptions.encryptionService`; callers: ai-assistant chat + session-key routes, enterprise `openCodeAgentRunner`.
- `packages/core/src/__tests__/encryption-key-getter-callers.test.ts`: three allowlist entries removed.
- Spec Changelog line.

## Non-goals

- No strict resolver, no `FallbackKmsService.resolveTenantWriteDek`, no `isCurrentKeyInHand` change (3c).
- No change in `packages/kms-driver-vault` or `fake-vault.ts` (3a).

## Risks

- Until 3c, these writers follow the service's legacy cache: a derived key cached during a Vault+fallback outage seals their writes for up to 15 min after recovery (disclosed in the spec; ship 3b and 3c in the same release).

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Implementation

- [x] 1.1 Credentials write resolver through the encryption service (3b.1) — 719f66213a
- [x] 1.2 OAuth pin split into write memo and read members (3b.3) — 719f66213a
- [x] 1.3 Session secret through the encryption service and its three callers (3b.1) — 13873e66b0
- [x] 1.4 Remove the three getter-gate allowlist entries (3b.4) — 4f34be89fe

### Phase 2: Tests and docs

- [x] 2.1 Unit tests per 3b.5 (new KmsService per simulated request) — 719f66213a, 13873e66b0
- [x] 2.2 Spec changelog line

PR: #11799 (https://github.com/open-mercato/open-mercato/pull/11799)
