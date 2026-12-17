---
surface: "Generic attachment upload POST /api/attachments and AttachmentAccessAction (STABLE §7, §2)"
classification: STABLE
waiver_by: pending
spec: .ai/specs/2026-10-01-attachment-access-resolvers.md
---

## Attachment upload owner authorization (#8891)

An upload can retain a protected owner association after the caller loses the right to create it. The generic route now evaluates `create` before storage and at commit. A compatibility bridge that still accepts the old write would preserve the authorization gap.

The named core-team acknowledgment and personal exact-head authorization and concurrency QA remain pending. See the [source review](https://github.com/open-mercato/open-mercato/pull/8975#pullrequestreview-6004454500), [upgrade instructions](../unreleased/2026-11-07-attachment-upload-owner-access.md) and [specification](../../.ai/specs/2026-10-01-attachment-access-resolvers.md#generic-upload-owner-authorization-8891).
