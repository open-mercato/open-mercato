---
spec: .ai/specs/GDPR/2026-11-16-audit-snapshot-redaction.md
---

## Historical audit credential cleanup

Stop old app and worker instances before running `yarn db:migrate` so they cannot write credentials back into the audit log. The migration permanently removes stored command payloads and undo tokens from existing `security.profile`, `checkout.link`, `checkout.template`, `devices.user_device`, `cart.cart_merge_log`, and `auth.user` action log entries. It preserves snapshots, changes, and context. If you need to repeat or reverse one of these actions, use the relevant application workflow. Undo and redo for the affected entries are permanently unavailable.

The cleanup requires no tenant encryption key and can resume after interruption. Installations without tenant encryption may have stored credentials in plaintext. Backups made before the migration can retain the original credentials until they expire.
