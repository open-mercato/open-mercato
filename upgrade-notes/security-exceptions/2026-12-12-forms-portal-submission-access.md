---
pr: 12784
surface: "Forms portal submission detail API (STABLE §7)"
classification: STABLE
waiver_by: "@pkarw"
spec: .ai/specs/2026-09-30-forms-module-into-core.md
---

## Forms portal submission access (2026-12-12, #12784)

Portal detail reads require a current actor assignment. A compatibility bridge that still permits reads without an active assignment would preserve the unauthorized disclosure of submission details. The route uses the existing not-found response and preserves authorized clients' response schema.

Deprecation steps 1–3 were waived by `@pkarw` on 2026-12-16 under the Emergency Security Exception (supersedes #12369). See the [client and operator upgrade instructions](../unreleased/2026-12-12-forms-portal-submission-access.md) and [compatibility rationale](../../.ai/specs/2026-09-30-forms-module-into-core.md#portal-submission-detail-authorization).
