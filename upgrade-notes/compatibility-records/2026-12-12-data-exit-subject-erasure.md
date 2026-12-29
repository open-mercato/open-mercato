---
kind: compatibility-record
---

## Subject erasure privacy handlers (2026-12-12)

Spec `.ai/specs/enterprise/GDPR/2026-12-08-data-exit-gdpr-subject-erasure.md`,
implemented in PR #12304.

| Surface | Change | Classification |
| --- | --- | --- |
| `PrivacyHandler` (§2) | `exportSubject(request)` remains required. The erasure and cleanup hooks are optional. | Preserved |
| Operation-specific types (§2) | `PrivacyErasureHandler` and `PrivacyPostEraseHandler` support drivers that implement erasure or cleanup only. | Additive |
| Erasure options (§2, §3) | `PrivacyEraseOptions` adds optional fields. `resolveEffectiveEraseMode` maps the existing `prefer` values to the corresponding new modes. | Additive with compatibility bridge |
| Erasure execution context (§2) | The optional `withReceipt` callback gives owners a transaction that fences the lease and commits the owner mutation together with its scoped result. Existing callers can omit it. | Additive |

Existing export handlers and callers keep their current contracts.
