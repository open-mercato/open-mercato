## Bootstrap password redaction (#7822)

The STABLE initialization stdout no longer includes plaintext passwords. A bridge would retain the disclosure. The [specification](../../.ai/specs/2026-10-27-bootstrap-credential-output-redaction.md) requires a non-author maintainer to approve the exception. The [author acknowledgment](https://github.com/open-mercato/open-mercato/pull/8089#issuecomment-6505347774) covers the proposed waiver and migration. Operators must supply credentials or use password reset and rotate previously exposed credentials.
