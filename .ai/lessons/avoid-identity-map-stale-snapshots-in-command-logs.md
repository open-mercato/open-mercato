---
title: "Avoid identity-map stale snapshots in command logs"
modules: ["audit_logs","cache","security"]
areas: ["module-data","debugging"]
topics: ["command-pattern","data-integrity","generated-files","database-migrations"]
---

# Avoid identity-map stale snapshots in command logs

**Context**: Command `buildLog()` in multiple modules loaded the "after" snapshot using the same non-forked `EntityManager` used earlier in `prepare()`. MikroORM's identity map returned cached entities, so `snapshotAfter` matched `snapshotBefore`.

**Problem**: Audit logs showed identical before/after snapshots even when updates occurred, because the EM cache was reused.

**Rule**: In `buildLog()`, always load snapshots using a forked `EntityManager` (or explicitly `refresh: true`). This guarantees a fresh DB read and avoids identity-map caching in logs.

**Historical data repair (#9144 / PR #9578)**: SQL matching a plaintext command ID skipped encrypted MFA audit rows, even though plaintext fixtures passed. Before writing a repair, inspect the owning encryption map and actual persisted selector/JSONB shapes. Without tenant keys, use a proven plaintext discriminator and erase affected encrypted JSONB columns rather than attempting JSON-key deletion inside ciphertext. Cover plaintext, encrypted and mixed states with real authenticated ciphertext, and assert that unrelated encrypted history is byte-identical. The MFA regression failed two encrypted-command cases before the discriminator fix.

**Applies to**: Any command that captures `snapshotBefore` in `prepare()` and later loads `snapshotAfter` in `buildLog()`.
