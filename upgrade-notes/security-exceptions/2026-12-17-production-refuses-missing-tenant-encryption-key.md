---
pr: 13248
surface: "Production startup with tenant encryption enabled and no configured key source"
classification: STABLE
waiver_by: pending
spec: https://github.com/open-mercato/open-mercato/blob/7112acc4f83486d1c2f9e96938a14ad9bed4221f/.ai/specs/2026-12-17-production-refuses-missing-tenant-encryption-key.md
---

## Production tenant encryption on v0.10.x

**Pending approval.** A named core maintainer must explicitly accept this exception for #13248 before merge. This record grants no waiver.

With tenant encryption enabled, the default KMS factory previously allowed production services to start without a configured key source. The plaintext fallback policy could then store sensitive fields unencrypted. A warning period would keep that exposure open. The change refuses production startup in this configuration. Development and tests retain their existing handling.

Operators and clients should follow the [v0.10.x migration guidance](../../UPGRADE_NOTES.md#production-tenant-encryption-10176) before deploying. The [source specification](https://github.com/open-mercato/open-mercato/blob/7112acc4f83486d1c2f9e96938a14ad9bed4221f/.ai/specs/2026-12-17-production-refuses-missing-tenant-encryption-key.md) describes the issue and the reason for immediate refusal.
