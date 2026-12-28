---
spec: .ai/specs/enterprise/agent-orchestrator/2026-12-25-native-agent-input-attachments.md
---

## Native Agent Input Attachments (`__files`) & `inbox_ops` Inbound Attachment Activation

Native `agent_orchestrator` agents (code-defined and `AGENT.md` file-defined) can now opt into receiving existing platform attachments (`image`, `pdf`, and UTF-8 text `'file'`) via the reserved `__files` input envelope, with fail-closed `attachmentService` authorization, mandatory bounded streaming, encrypted provenance (`agent_runs.input_attachments`), viewer-gated run detail (`GET /api/agent_orchestrator/runs/[id]`), memory-safe observer/trace capture, and rerun/eval replay continuity. Specification: [`2026-12-25-native-agent-input-attachments.md`](../../.ai/specs/enterprise/agent-orchestrator/2026-12-25-native-agent-input-attachments.md).

### Operational Side Effect: Automatic Activation of `inbox_ops` Inbound Attachment Ingestion

`agent_orchestrator` now declares `enforcesOwnerAccessOnDirectReads = true` in `packages/enterprise/src/modules/agent_orchestrator/data/attachment-access.ts`, clearing `listUnguardedAttachmentReaders()`.

Per [`2026-11-09-inbox-ops-inbound-attachments.md`](./2026-11-09-inbox-ops-inbound-attachments.md), once `listUnguardedAttachmentReaders()` returns `[]`, Resend inbound email attachment ingestion in `inbox_ops` **activates automatically**.

**Operator action required before deploying if both `agent_orchestrator` and `inbox_ops` are enabled:**

1. Ensure background workers are running for the `inbox-ops-attachment-ingest` queue (otherwise inbound emails carrying attachments remain `pending`).
2. Verify tenant attachment quotas and confirm `RESEND_API_KEY` has permission to read received emails and their attachments.
3. Alternatively, set `INBOX_OPS_ATTACHMENTS_ENABLED=false` to keep inbound email attachment ingestion disabled.

### Additional Operator & Developer Notes

- **Migrations:** Run `yarn db:migrate` to apply the stacked nullable `agent_runs.input_attachments` migration (`Migration20261228120000_agent_run_input_attachments`) and the forward-only encryption-map backfill migration (`Migration20261228120100_agent_run_input_attachments_encryption`) covering pre-existing tenants.
- **Strict `__files` enforcement:** Native agents omitting `acceptedMediaTypes`, `runtime: 'external'` agents, and nested `delegate_agent` sub-runs now reject non-empty or malformed `__files` fail-closed with `422` (`agent_attachment_not_accepted` or `agent_attachment_envelope_invalid`) instead of dropping the envelope.
- **Invoker org-scope enforcement:** `resolveCallerAcl` now delegates to `loadInvokerAcl`, enforcing organization membership (including `'__all__'` wildcard support for non-superadmin users) on all native runs, including attachment-free runs.
- **Observer `FilePartSummary`:** Non-lightweight `input.observe` callbacks on `runAiAgentObject` now receive `{ type: 'file', mediaType, bytes, sha256 }` `FilePartSummary` objects in `onModelCallStart.messages` instead of raw binary buffers or base64 strings.
- **Limits & Kill Switch:** Configure limits via `OM_AGENT_NATIVE_ATTACHMENT_MAX_COUNT`, `OM_AGENT_NATIVE_ATTACHMENT_MAX_IMAGE_BYTES`, `OM_AGENT_NATIVE_ATTACHMENT_MAX_PDF_BYTES`, `OM_AGENT_NATIVE_ATTACHMENT_MAX_TEXT_BYTES`, `OM_AGENT_NATIVE_ATTACHMENT_MAX_TEXT_CHARS`, and `OM_AGENT_NATIVE_ATTACHMENT_MAX_TOTAL_BYTES`. Set `OM_AGENT_NATIVE_ATTACHMENT_MAX_COUNT=0` for an immediate rollback kill switch.
