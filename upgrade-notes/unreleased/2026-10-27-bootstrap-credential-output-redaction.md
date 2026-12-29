---
pr: 8089
spec: .ai/specs/2026-10-27-bootstrap-credential-output-redaction.md
---

## Bootstrap password redaction (#8089)

`mercato init` masks derived admin/employee passwords in production; the owner
password was already hidden. Non-production summaries keep showing per-account
passwords, while integration-test mode always displays `[redacted]`. Module
command banners mask secret-bearing options in both `--option value` and
`--option=value` forms. CLI-owned failure diagnostics also mask known credential
inputs and URI passwords. Commands, flags, execution arguments and exit codes stay
the same; production automation that reads derived passwords from stdout must change.

**Client/module authors:** remove production password-line parsing and pass credentials through
the existing inputs. Custom module commands must continue sanitizing their own
output; the dispatcher cannot protect arbitrary output emitted by a module.

**Operators:** provide known bootstrap passwords from your secret manager through
`OM_INIT_SUPERADMIN_PASSWORD`, `OM_INIT_ADMIN_PASSWORD` and
`OM_INIT_EMPLOYEE_PASSWORD`, or use the configured password-reset flow for accounts
whose passwords were generated. No replacement plaintext credential file is written.
Rotate bootstrap credentials exposed by earlier initialization runs and review
access to retained terminal, CI and deployment logs. Existing log copies are not
removed by this upgrade.

This narrow production security-output removal has no compatibility toggle: a bridge would
retain the disclosure. See the [spec](../../.ai/specs/2026-10-27-bootstrap-credential-output-redaction.md)
and the [compatibility record](../compatibility-records/2026-10-27-bootstrap-credential-output-redaction.md). [Author acknowledgment](https://github.com/open-mercato/open-mercato/pull/8089#issuecomment-6505347774) · [Maintainer waiver (@pkarw, 2026-12-18)](https://github.com/open-mercato/open-mercato/pull/13063#issuecomment-7846053751).
