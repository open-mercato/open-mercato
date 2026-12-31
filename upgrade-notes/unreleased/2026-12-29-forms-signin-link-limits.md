---
spec: .ai/specs/2026-09-30-forms-module-into-core.md
---

## Enforce sign-in distribution limits on portal form submissions (#14657)

No database migration.

`POST /api/forms/form-submissions`, `POST /api/forms/form-submissions/[id]/submit`, and customer-session requests to `POST /api/forms/public/submissions/[id]/submit` now enforce sign-in distribution (`requireCustomerAuth: true`) constraints when a form has one or more sign-in links.

- **Clients.** Portal callers starting a submission for a form with sign-in link(s) may pass an optional `distributionId` (or `distribution_id`) and/or `slug` field in the `POST /api/forms/form-submissions` request body. Portal start and submit routes now return `410 GONE` when the sign-in distribution is paused, closed, not yet open, expired, or has reached `maxResponses`, and `409 ALREADY_SUBMITTED` when `allowMultipleSubmissions` is `false` and the customer already has a submitted response for that form/distribution. Forms with no sign-in distributions retain their existing unrestricted portal behavior.
- **Operators.** No database migration or configuration change is required. Existing response counters on sign-in distributions now increment atomically on customer submit.
