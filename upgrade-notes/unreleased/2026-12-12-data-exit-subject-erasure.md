---
pr: 12304
spec: .ai/specs/enterprise/GDPR/2026-12-08-data-exit-gdpr-subject-erasure.md
---

## Enterprise subject erasure (#12304)

Apply the bundled migrations before granting erasure access. Audit cleanup uses
the new `audit_logs` migration that adds `stripped_at` to action logs.

- Grant `data_exit.subject_anonymize` or `data_exit.subject_delete` to the roles
  responsible for erasure. Enable `data_exit.requireTwoPersonErasureApproval`
  for tenants that require independent approval, and grant
  `data_exit.subject_erasure_approve` to the approvers.
- Existing privacy export handlers keep their required
  `PrivacyHandler.exportSubject(request)` method. Module authors can opt into
  erasure using `PrivacyErasureHandler` or cleanup using `PrivacyPostEraseHandler`.
  Existing erase handlers can continue accepting `{ dryRun, prefer }` while
  adopting the new explicit `mode` option.
- Existing `subject-export --subject <kind:id>` CLI scripts continue to create
  and execute exports. To review a plan first, add `--preview`, then rerun
  with the selected subjects, `--apply --plan-hash <token>`, and
  `--actor <userUuid>`.
