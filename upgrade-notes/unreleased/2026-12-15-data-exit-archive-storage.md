---
spec: .ai/specs/enterprise/2026-11-25-data-exit-kit.md
---

## Data Exit archive storage

Data Exit resolves the archive backend from the shared, private `data_exit` partition. If you use S3 for this partition, configure its bucket and operator-managed ambient credentials or an environment credential prefix.

If existing archives were written to a different backend, pause Data Exit workers and archive cleanup before upgrading. Reconcile retained parts and pending uploads on the previous backend. Preserve archives required by your retention policy in trusted storage or regenerate the exports as appropriate. Verify cleanup on the previous backend before resuming expiry and privacy erasure, since a deletion on the new backend can succeed when a key is absent there.

No database migration is required.
