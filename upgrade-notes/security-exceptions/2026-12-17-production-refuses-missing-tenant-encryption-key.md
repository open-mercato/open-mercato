---
surface: "Production startup with tenant data encryption on and no key source (createKmsService no-op fallback; shared encryption runtime behaviour)"
classification: STABLE
spec: .ai/specs/2026-12-17-production-refuses-missing-tenant-encryption-key.md
---

## Production refuses to start without a tenant encryption key (2026-12-17)

**Surface.** In production, with `TENANT_DATA_ENCRYPTION` on (the default) and no tenant key, Vault credentials or KMS driver, `createKmsService()` returned a `NoopKmsService` after one warning (`packages/shared/src/lib/encryption/kms.ts`, `buildImplicitKmsService`). Startup succeeded and every column covered by an encryption map was written as plaintext, while the runtime still reported encryption as on.

**Qualifying argument.** The tolerated startup is the vulnerability: a deployment that forgot its key silently stores personal data unencrypted (GDPR Art. 32(1)(a)). A one-minor warning bridge would keep that state reachable for every installation that upgrades without reading the notes, and each day under it adds plaintext rows that later need re-encryption. Continuing to start is the exploit; no partial bridge closes it.

**What changed.** Production processes now exit 1 before serving or consuming work, with a message naming `TENANT_DATA_ENCRYPTION_KEY`, `VAULT_ADDR` and the explicit opt-out `TENANT_DATA_ENCRYPTION=no`. Development, tests, `next build` and the production-mode children of `mercato server dev` keep the warning. The dev marker is honoured only when its value is the parent process id and that parent is not pid 1, so it cannot be carried into a production environment. No vulnerable branch remains: the only ways to run without encryption are the explicit, logged `TENANT_DATA_ENCRYPTION=no` and a development runtime.

**Migration.** Configure a key source or set `TENANT_DATA_ENCRYPTION=no`, then restart. See the [upgrade note](../unreleased/2026-12-17-production-refuses-missing-tenant-encryption-key.md).

**Sign-off.** Requested for issue #10176, where @haxiorz chose immediate refusal over a one-minor warning. The named core-team waiver comment on the PR is still required before merge.
