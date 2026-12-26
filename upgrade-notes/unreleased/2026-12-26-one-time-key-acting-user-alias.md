## Acting users for one-time API keys

Use `actingUserId` when issuing a one-time API key on behalf of a person. Their current permissions limit what the key can do. The key stays independent of their session.

Migrate callers from `IssueOneTimeApiKeyInput.sessionUserId` to `actingUserId`. The issuer accepts the deprecated alias until at least 0.14.0. It rejects blank IDs and conflicting values when both fields are supplied.

Existing session-key APIs are unchanged. This alias requires no additional data migration. See [the workflow compatibility specification](https://github.com/open-mercato/open-mercato/blob/main/.ai/specs/2026-12-26-workflow-and-schedule-compatibility.md).
