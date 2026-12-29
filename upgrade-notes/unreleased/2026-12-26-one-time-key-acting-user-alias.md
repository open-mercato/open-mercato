---
pr: 14415
spec: .ai/specs/2026-12-26-workflow-and-schedule-compatibility.md
---

## One-time key human identity alias (#14415)

One-time API-key issuance uses `actingUserId` to cap a delegated key with the human actor's live ACL without classifying the key as session-bound. The optional `IssueOneTimeApiKeyInput.sessionUserId` remains a deprecated alias until at least 0.14.0 and is normalized at the issuer boundary. Migrate issuer callers to `actingUserId`. Blank supplied identities or conflicting aliases are rejected before issuance. Existing session-key APIs are unchanged; no stored-data migration is needed. See `.ai/specs/2026-12-26-workflow-and-schedule-compatibility.md`.
