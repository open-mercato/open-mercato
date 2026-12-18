---
surface: "Production startup with tenant data encryption on and no key source (createKmsService no-op fallback; shared encryption runtime behaviour)"
classification: STABLE
waiver_by: pending
spec: .ai/specs/2026-12-17-production-refuses-missing-tenant-encryption-key.md
---

## Production refuses to start without a tenant encryption key (2026-12-17)

**Surface.** Production could start with `TENANT_DATA_ENCRYPTION` on and no tenant key, Vault credentials or KMS driver. In this configuration `createKmsService()` returned a `NoopKmsService`. The default `reject` policy refused writes of encrypted fields at request time. Installations using the `plaintext` policy could still write those fields unencrypted while tenant encryption was configured as on.

**Qualifying argument.** A warning-only bridge for missing key configuration would continue to admit workloads that expect tenant encryption. Under the `plaintext` policy those workloads can still store personal data unencrypted. Refusing startup closes this missing-configuration path while preserving the separately documented policy for a configured key provider that becomes unavailable.

**What changed.** Production processes now exit 1 before serving or consuming work, with a message naming `TENANT_DATA_ENCRYPTION_KEY`, `VAULT_ADDR`, `OM_KMS_DRIVER` and the explicit opt-out `TENANT_DATA_ENCRYPTION=no`. Development, tests, `next build` and the production-mode children of `mercato server dev` keep the existing warning. `mercato server start` strips the internal development marker before dispatching its children.

**Migration.** Configure a key source or set `TENANT_DATA_ENCRYPTION=no`, then restart. See the [upgrade note](../unreleased/2026-12-17-production-refuses-missing-tenant-encryption-key.md).

**Sign-off.** Requested for issue #10176, where @haxiorz chose immediate refusal over a one-minor warning. The named core-team waiver comment on the PR is still required before merge.
