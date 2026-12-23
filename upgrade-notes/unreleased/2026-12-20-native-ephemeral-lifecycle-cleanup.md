---
pr: 13109
spec: .ai/specs/2026-12-20-native-ephemeral-lifecycle-cleanup.md
---

## Native ephemeral cleanup and optional start policy (#13109)

No database migration or mandatory caller change. Existing ordinary native startup keeps its default three attempts for recognized port-binding timeouts. Programmatic callers may select one underlying driver-start call and an in-process lifecycle observer; neither proves global native allocation or transport completeness.

Cleanup now attempts independent stages after startup/database-stop/runtime-lock failures, retains the original error and each additional failure, and rejects incomplete teardown rather than silently succeeding. Known container IDs support stop/removal after a failed start. A failed known-resource cleanup prevents another start retry. Callers handling cleanup errors can inspect NativeLifecycleError.failures and cause.

Full strict native lifecycle remains unavailable: any defined strict request refuses before Docker/context/lock/dynamic native import/start in the managed start function. Pre-hook/lost-response ownership, independent all-resource cleanup, authenticated supervision and byte admission are not supplied. No currency-header or financial contract change accompanies this correction.
