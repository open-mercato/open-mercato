# Create a Vault key for new tenants on Vault+fallback installs

Engine: om-auto-create-pr (steps: 4, --loop: no)

## Goal

Fix a regression from #11616: on installs with Vault and the env fallback key, a new tenant
(tenant-create command, `setupInitialTenant`) never gets a Vault DEK while Vault is healthy.
`requireWriteDek` looks the key up first; `FallbackKmsService.getTenantDek` answers the derived
fallback key when Vault has none, so provisioning (`kms.createTenantDek`) never runs.

## Scope

- `packages/shared/src/lib/encryption/tenantDataEncryptionService.ts` — additive
  `RequireWriteDekOptions.provisionFirst`: while the KMS is healthy, provision before the lookup.
- `packages/core/src/modules/directory/commands/tenants.ts`, `packages/core/src/modules/auth/lib/setup-app.ts` —
  pass `{ provisionFirst: true }` for the brand-new tenant id.
- Tests in shared and core.

Non-goals: Phase 3 of `.ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md`; no spec edits.

## Implementation Plan

### Phase 1: Fix
- Step 1.1: add `provisionFirst` to `requireWriteDek` (one provisioning attempt, rest unchanged).
- Step 1.2: use it in the tenant-create command and `setupInitialTenant`.

### Phase 2: Tests
- Step 2.1: unit tests for `requireWriteDek({ provisionFirst })` across Vault+fallback healthy/outage, Vault-only, env-only, keyless.
- Step 2.2: pg test: tenant create with healthy fake Vault + fallback stores the Vault key.

## Risks

- One extra KMS write call per new tenant (same as before #11616); ordinary writes never pass the option.

## Progress

PR: #11793

- [x] Phase 1 Step 1.1 bafb2ef0b3
- [x] Phase 1 Step 1.2 bafb2ef0b3
- [x] Phase 2 Step 2.1 892ed708ec
- [x] Phase 2 Step 2.2 892ed708ec
