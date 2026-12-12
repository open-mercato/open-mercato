---
pr: 8089
surface: "mercato init credential output"
classification: STABLE
waiver_by: pending
spec: .ai/specs/2026-10-27-bootstrap-credential-output-redaction.md
---

## Bootstrap credential output (2026-10-27, #7822)

The STABLE initialization summary lists accounts with masked passwords. A bridge would continue disclosing plaintext credentials in terminal and deployment logs. Commands and flags stay unchanged.

Clients must stop parsing passwords from stdout. Operators should supply credentials through existing inputs or use password reset and rotate previously exposed credentials. See the [migration guide](../unreleased/2026-10-27-bootstrap-credential-output-redaction.md).

[PR author @haxiorz acknowledged the waiver of steps 1–3 and the migration](https://github.com/open-mercato/open-mercato/pull/8089#issuecomment-6505347774). The [specification](../../.ai/specs/2026-10-27-bootstrap-credential-output-redaction.md#migration--backward-compatibility) also requires explicit approval from a non-author maintainer. That decision remains pending.
