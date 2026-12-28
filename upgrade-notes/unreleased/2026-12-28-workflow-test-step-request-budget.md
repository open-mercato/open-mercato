---
pr: 14686
spec: .ai/specs/2026-12-26-workflow-and-schedule-compatibility.md
---

## Workflow test-step request budget (#14686)

No database migration or persisted workflow rewrite.

- `POST /api/workflows/definitions/[id]/test-step` now rejects compact UTF-8 JSON
  bodies above 1 MiB, supplied `stepId` values above 255 characters, and
  `activityType` values above 100 characters. The existing 400 response envelope
  is retained, and the payload-limit detail is translated in the request locale.
- Custom clients should preserve their original samples, send only context needed
  by the selected activity, use identifiers within the bounds, and split independent
  previews across requests. Do not silently truncate semantic input.
- In-process consumers keep the unchanged shape-only `testWorkflowStepInputSchema`.
  Use the additive `testWorkflowStepWriteSchema` when validating HTTP requests.
- `@open-mercato/shared/lib/string/bracedTokens` is a new additive pure utility
  entry point; no existing import path, interpolation signature or event changes.
- Operators should communicate the dry-run budget to custom clients and retain
  the scanner hardening when backporting. Deployment requires no data reset.
