---
pr: 8089
surface: "mercato init production derived-account credential output"
classification: STABLE
waiver_by: "@pkarw"
spec: .ai/specs/2026-10-27-bootstrap-credential-output-redaction.md
---

## Bootstrap credential output (2026-10-27, #7822)

The STABLE production initialization summary masks derived admin/employee passwords and preserves the existing hidden owner marker. Non-production summaries retain actual login passwords; integration summaries remain redacted. A bridge would continue disclosing plaintext credentials in terminal and deployment logs. Commands and flags stay unchanged.

Production clients must stop parsing derived passwords from stdout. Operators should supply credentials through existing inputs or use password reset and rotate previously exposed credentials. See the [migration guide](../unreleased/2026-10-27-bootstrap-credential-output-redaction.md).

[PR author @haxiorz acknowledged the waiver of steps 1–3 and the migration](https://github.com/open-mercato/open-mercato/pull/8089#issuecomment-6505347774). Non-author core-team maintainer `@pkarw` approved the Emergency Security Exception waiver of steps 1–3 and migration on 2026-12-18 ([acknowledgment](https://github.com/open-mercato/open-mercato/pull/13063#issuecomment-7846053751)). See the [specification](../../.ai/specs/2026-10-27-bootstrap-credential-output-redaction.md#migration--backward-compatibility).
