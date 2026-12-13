# Capability: tenant-data-encryption-unavailable

Lets operators decide what tenant data writes and reads do when tenant data encryption is on but no usable tenant key is available, so encrypted data is never silently stored or served unencrypted.

## Requirement: Policy env var
The system SHALL read `OM_ENCRYPTION_UNAVAILABLE_POLICY` as `reject` or `plaintext`, defaulting to `reject`.

### Scenario: Unset, blank or invalid value
- WHEN `OM_ENCRYPTION_UNAVAILABLE_POLICY` is unset, blank or invalid
- THEN the policy is `reject`, and an invalid value logs one warning per process

### Scenario: Plaintext opt-out
- WHEN the policy is `plaintext`
- THEN the pre-change write behaviour applies to tenant data, including secret fields in ordinary encryption maps and web-search adapter secrets (not explicitly flagged secrets), and encrypted custom fields are stored as plaintext with a warning

Source: .ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md

## Requirement: Write to an encrypted field with no usable key
The system SHALL refuse, under `reject`, a write that would persist an encrypted field as plaintext.

### Scenario: No write key under reject
- WHEN encryption is enabled, the entity has encrypted fields and a key id, at least one would be persisted as plaintext, no write key is available AND the policy is `reject`
- THEN the write fails with `EncryptionUnavailableError` (HTTP 503, `code: ENCRYPTION_UNAVAILABLE`) and the transaction rolls back

### Scenario: Clearing a value
- WHEN the encrypted value written is empty (`''`, `{}` or `[]`)
- THEN no write key is required

Source: .ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md

## Requirement: Encrypted custom-field write with no usable key
The system SHALL apply the unavailable policy to encrypted custom-field writes.

### Scenario: Reject
- WHEN no write key is available AND the policy is `reject`
- THEN the response is HTTP 503 `{ error: 'api.errors.serviceUnavailable', code: 'ENCRYPTION_UNAVAILABLE' }`, with `Retry-After` while Vault or a KMS driver is configured, and a tenant whose key is cached keeps encrypting

### Scenario: Plaintext
- WHEN no write key is available AND the policy is `plaintext`
- THEN the value is stored as plaintext and a throttled warning is logged

Source: .ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md

## Requirement: Tenant-scoped command with no usable key
The system SHALL check the write key of a tenant-scoped command before its handler runs.

### Scenario: No key under reject
- WHEN a command runs with a tenant id (from `ctx.tenantId`, `ctx.organizationScope.tenantId`, the authenticated user, or the command input), no write key is available AND the policy is `reject`
- THEN the command fails with `EncryptionUnavailableError` before its handler runs, and no row, custom field, audit row, event or index update is written for the pinned tenant scope

Source: .ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md

## Requirement: Key pinned for the command
The system SHALL seal every encrypted write a tenant-scoped command makes for its tenant with the key taken when it started.

### Scenario: Key lost mid-command
- WHEN a tenant-scoped command has started with a write key AND the key becomes unavailable before its custom-field, audit or index writes
- THEN those writes, up to the return of `execute()` or `undo()` and including awaited post-commit side effects, use the pinned key

### Scenario: Other audit tenant
- WHEN the handler's metadata selects an audit tenant other than the pinned one
- THEN that tenant's writes use the normal lookup and can still fail after commit (documented residual)

Source: .ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md

## Requirement: Audit tenant of an auth-null command
The system SHALL attribute the audit row of an `auth: null` command to its context tenant when the handler reports none.

### Scenario: Context tenant present
- WHEN the handler reports no tenant, `auth` is `null`, AND the context supplies a tenant
- THEN the `ActionLog` row takes `ctx.tenantId`, else `ctx.organizationScope.tenantId`, and is encrypted under that tenant's key

Source: .ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md

## Requirement: Tenant creation with no usable key
The system SHALL provision a new tenant's key before writing the tenant.

### Scenario: Reject
- WHEN the tenant-create command or first-tenant setup cannot provision the new tenant's key AND the policy is `reject`
- THEN it fails with `EncryptionUnavailableError` and no tenant, organization or user row is written

### Scenario: Plaintext
- WHEN the key cannot be provisioned AND the policy is `plaintext`
- THEN the tenant is created and a warning is logged

Source: .ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md

## Requirement: Access-logged read with no usable key at admission
The system SHALL refuse an access-logged read whose access-log row could not be sealed.

### Scenario: Reject
- WHEN the read is access-logged, through the factory or a custom route that calls `logCrudAccess`, the key check at admission fails AND the policy is `reject`
- THEN the read fails with `EncryptionUnavailableError` (503)

Source: .ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md

## Requirement: Access-log row persisted with no usable key
The system SHALL NOT store an access-log row in plaintext under `reject`.

### Scenario: Key lost after admission
- WHEN the access-log write runs, no write key is available AND the policy is `reject`
- THEN the write fails, no row is stored and the failure is logged; a read admitted earlier is not recalled

Source: .ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md

## Requirement: Update of a row while no write key is available
The system SHALL leave encrypted fields outside the change set untouched when no write key is available.

### Scenario: Unrelated edit
- WHEN an entity with encrypted fields is flushed, no write key is available AND no encrypted field in the change set is non-null
- THEN the update succeeds under either policy and the encrypted fields absent from the change set are left untouched in the database

Source: .ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md

## Requirement: Cached key while the KMS instance is unhealthy
The system SHALL keep encrypting and decrypting for a tenant whose key is cached while the KMS instance is unhealthy.

### Scenario: Write with a cached key
- WHEN the KMS instance is unhealthy AND the tenant's write key is cached
- THEN the tenant keeps encrypting with it

### Scenario: Read with and without a cached key
- WHEN the KMS instance is unhealthy
- THEN a tenant whose key is cached reads decrypted values on every path, a tenant without a cached key gets 503 `ENCRYPTION_UNAVAILABLE` for a read that finds a value still sealed (never ciphertext; plaintext values and a value no available key opens while the current key is in hand are returned as stored; the staff identity checks keep the stored value), and no KMS call is made per row

### Scenario: Selected driver outage on read
- WHEN a selected KMS driver throws on a key lookup for a read
- THEN the read answers 503 `ENCRYPTION_UNAVAILABLE` and never returns ciphertext

Source: .ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md

## Requirement: Vault configured, env fallback key present
The system SHALL never seal a write with the env-derived key while Vault is configured (a non-empty `VAULT_ADDR`, with or without `VAULT_TOKEN`); the derived key stays a read key.

### Scenario: Vault unavailable or refusing
- WHEN Vault is unreachable, refuses the token, answers 429, has no KV v2 route for the key path, or reports the tenant key deleted, AND the tenant's Vault key is not held by the process
- THEN no key is created, the write follows the unavailable policy (`reject`: 503 `ENCRYPTION_UNAVAILABLE`; `plaintext`: stored as plaintext with a warning), and derived-sealed values stay readable

### Scenario: Tenant Vault key held by the process
- WHEN Vault is unavailable AND the tenant's Vault key is in the process-wide key maps
- THEN writes and reads keep using that key

### Scenario: Vault token missing
- WHEN `VAULT_ADDR` is non-empty AND `VAULT_TOKEN` is empty
- THEN there is no write key (the policy applies, no `Retry-After`), derived-sealed values stay readable with a fallback key, and the startup line names the missing token without printing any value

### Scenario: Legacy key getters
- WHEN a caller uses the deprecated `getDek`/`createDek` or `KmsService.getTenantDek`/`createTenantDek`, a subclass overrides `getDek`, or a replacement service implements only `getDek`/`createDek`
- THEN the legacy selection (Vault key, else derived key) applies until `getDek` is removed, and the first derived key handed out while Vault is configured logs one warning per process

Source: .ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md

## Requirement: Vault configured and healthy, tenant without a Vault key
The system SHALL create the tenant's Vault key on its first encrypted write and use it for writes.

### Scenario: First encrypted write
- WHEN Vault is healthy, answers that the tenant key is absent, AND a write sets an encrypted field
- THEN a Vault key is created (check-and-set 0, adopting a key another process created), every encrypted column of that row is re-sealed with it, and older derived-sealed values stay readable

### Scenario: Plaintext-only update
- WHEN an update sets no encrypted field
- THEN derived-sealed values are left as they are

### Scenario: Reads of a tenant without a Vault key
- WHEN a tenant without a Vault key is read
- THEN no key is created, the absent answer is remembered for `VAULT_RECOVERY_COOLDOWN_MS` (at most one Vault request per cooldown per process), and a key another process creates is used for reads within one cooldown

### Scenario: Token without create
- WHEN the token cannot create the missing key
- THEN the write follows the unavailable policy (503 under `reject`)

Source: .ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md

## Requirement: Flagged secrets fail closed
The system SHALL refuse a write passed with `secret: true` that cannot be encrypted, under either policy.

### Scenario: No key
- WHEN a write passes `secret: true` and no write key is available
- THEN it fails with `EncryptionUnavailableError`

Source: .ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md

## Requirement: Web-search adapter secrets with no usable key
The system SHALL apply the unavailable policy to web-search adapter secrets.

### Scenario: Reject
- WHEN no write key is available AND the policy is `reject`
- THEN the settings save fails with 503 and nothing is stored

### Scenario: Plaintext
- WHEN no write key is available AND the policy is `plaintext`
- THEN the secret is stored with `encrypted: false` and a warning

Source: .ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md

## Requirement: mercato init key preflight
The system SHALL check the tenant key source before `mercato init` migrates or drops anything.

### Scenario: Missing or unreachable key source under reject
- WHEN encryption is enabled AND (no Vault config and no usable key) OR (Vault configured but unreachable, sealed, refusing the token, or missing `read`/`create` capability on the tenant-key path) AND the policy is `reject`
- THEN init aborts before any database write with exit status 78 and a message naming the failed check and its remedy

### Scenario: Plaintext
- WHEN the check fails AND the policy is `plaintext`
- THEN init warns and continues

### Scenario: Initialized database
- WHEN the database is already initialized
- THEN `--skip-if-initialized` exits 0 without the check, and the existing-users abort is unchanged

### Scenario: Fresh install
- WHEN the `.env` key line is empty, `NODE_ENV` is not `production`, neither Vault nor `OM_KMS_DRIVER` is configured, `ALLOW_DERIVED_KMS_FALLBACK` is not on, AND the database holds no tenant
- THEN `mercato init`, `yarn setup` and `yarn dev` write a generated key into that line and no other line changes

Source: .ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md
