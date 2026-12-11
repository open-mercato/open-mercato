# Capability: pluggable-kms-drivers

Enables OSS and Enterprise Open Mercato deployments to register and activate npm KMS driver packages (including the packaged Vault default and opt-in OpenBao driver) through `src/providers/kms.ts` and `OM_KMS_DRIVER` with fail-closed safety.

## Requirement: Explicit npm driver selection
The app SHALL activate an installed compatible driver by registered ID across web, worker, scheduler, setup and application CLI processes.

### Scenario: A new package works without Core changes
- WHEN an app adds and registers a compatible OSS driver under a previously unknown npm name and selects its ID
- THEN the production web build and separately started CLI and worker use the same deployment's keys with Enterprise disabled

### Scenario: Package selection is invalid
- WHEN selection is unknown, missing, mismatched, ineligible or unavailable before startup
- THEN the affected process returns a sanitized failure and keeps protected workloads out of service

Source: .ai/specs/2026-11-25-pluggable-kms-drivers.md

## Requirement: Selected drivers refuse unsafe operations
An explicitly selected npm driver SHALL refuse protected writes when the configured key cannot be obtained.

### Scenario: Key unavailable
- WHEN an encrypted write needs a key and the selected driver times out, denies access or cannot return the authoritative DEK
- THEN the write fails before commit and retries cannot produce plaintext or alternate-key ciphertext

### Scenario: Selection omitted
- WHEN the deployment uses the legacy selection path
- THEN existing Vault, derived-key and disabled selection remains governed by the existing policy and the separately tracked outage policy

Source: .ai/specs/2026-11-25-pluggable-kms-drivers.md

## Requirement: Vault is a packaged default driver
The monorepo app and generated standalone app SHALL ship the same Vault npm package and registration. Existing Vault configuration SHALL continue to select that driver when a deployment omits `OM_KMS_DRIVER`.

### Scenario: Existing Vault deployment upgrades
- WHEN a deployment built from either template boots with its existing Vault environment and omits `OM_KMS_DRIVER`
- THEN the default registration resolves the Vault npm package and reads the same authoritative key at the same Vault KV v2 path

### Scenario: Vault is selected explicitly
- WHEN `OM_KMS_DRIVER=open-mercato/vault` is set and Vault cannot provide the configured key
- THEN protected work fails under the explicit-driver safety policy

Source: .ai/specs/2026-11-25-pluggable-kms-drivers.md

## Requirement: OpenBao is a qualified OSS driver
An OSS deployment SHALL be able to install and select the OpenBao package through the public npm contract.

### Scenario: Standalone deployment uses OpenBao
- WHEN a standalone app with Enterprise disabled installs and registers the packed OpenBao driver and selects `open-mercato/openbao`
- THEN web, worker and key-consuming CLI processes use the same persisted scoped DEKs before and after restart

### Scenario: OpenBao is unavailable or rejects a scoped key
- WHEN a process cannot authenticate or unwrap a DEK, or a stored envelope belongs to a different scope
- THEN protected writes fail without provisioning a replacement or switching providers

Source: .ai/specs/2026-11-25-pluggable-kms-drivers.md
