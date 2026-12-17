---
pr: 12491
spec: .ai/specs/2026-04-15-wms-phase-1-core-inventory.md
---

## WMS CSV import batch retries (#12491)

Keep the original `importBatchId` and row numbers for retries, including when revalidating. An unchanged row that already posted returns its saved movement. An edited row with the same identity fails with `import_row_replay_mismatch`. Revalidate reconcile rows against live stock and keep the original absolute target on retry. Use a new batch ID for a separate import.

Drain in-flight CSV import requests on older application instances before sending retries to upgraded instances. The upgraded code finds already committed legacy movements by batch and row metadata. An older in-flight writer does not take the new row lock and can still post the same row during a mixed-version rollout.
