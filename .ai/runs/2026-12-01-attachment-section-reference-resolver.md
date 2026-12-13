# Execution plan — attachment-section reference resolver

Source doc: .ai/specs/enterprise/agent-orchestrator/2026-10-21-output-integrity-guardrails.md

## Goal

Ship the first production `reference_exists` resolver: `attachments.document_section`, which verifies that a document-section citation (`<attachmentId>#<anchorKey>`, the `ref` emitted by `attachments.get_document_sections`) exists in the run's tenant and organization — and document how modules write their own resolvers.

## Context

Coverage audit #9648, feature row 32 ("Referenced records and rules verified to exist"), gap C-10: the only resolver that ships is the in-memory `agent_examples.support_policy` demo (`apps/mercato/src/modules/agent_examples/lib/supportPolicies.ts:72-80`), which ignores scope by design. The spec keeps resolvers in owning modules (`…output-integrity-guardrails.md:214,240`); this run follows that design. B-9 (clickable section citations) already landed, so section citations are the natural first real reference type.

## Scope

- `packages/core/src/modules/attachments/lib/documentStructure/referenceResolver.ts` (new): resolver implementing `AgentReferenceResolver` from `@open-mercato/shared/lib/ai/referenceResolver`.
  - Parses refs with the existing `parseCitationRef`; unparseable → `not_found`.
  - Batched, read-only, every query filtered by `tenantId` + `organizationId`, through `findWithDecryption`: attachments (`id $in`), live extractions (`deletedAt: null`, newest per attachment), sections (`extractionId $in`, `anchorKey $in`).
  - Version = the section's `textSha256`; a pinned version that differs → `version_mismatch` with the current hash.
  - Read access: each cited attachment must pass the document-structure read check (`evaluateAttachmentAccess`, action `read`) for the run principal; otherwise `not_found` with no version. Returns only a status and hash, never content.
- `packages/core/src/modules/attachments/di.ts`: register under `agentReferenceResolverDiKey('attachments.document_section')`.
- Unit tests: exists, not found (unknown attachment / anchor / malformed ref), stale extraction ignored, version match/mismatch, two-organization isolation (a ref from org B resolves `not_found` for org A, every query carries both scope keys), one batch.
- Docs: a user-facing page on `reference_exists` + writing a resolver + the shipped resolver, under `apps/docs/docs/framework/ai-assistant/`.
- Spec changelog line in the output-integrity spec.

## Non-goals

- No resolver for other entities (customers, catalog, sales) — follow-ups.
- No change to the demo resolver. The shared contract and the rule change only additively (review of #11420): an optional `principal` on the resolver scope, forwarded by the rule.
- No new API route, entity or migration.

## Risks

- Existence oracle (resolved in review): a restricted section's existence and hash leaked within the org. Fixed by forwarding the run principal and applying the attachment read check.
- Integration test: verifying the resolver end-to-end needs a real model run (TC-AGENT-INT-004 skips without a provider); scope isolation is covered by unit tests over the fake EM used by `service-access.test.ts`.

## Implementation Plan

### Phase 1: Resolver
1.1 Add the resolver with batched scoped lookups.
1.2 Register it in attachments DI.
1.3 Unit tests incl. two-organization isolation.

### Phase 2: Docs and spec
2.1 Docs page on reference_exists and resolvers.
2.2 Spec changelog entry.

## Progress

PR: #11420

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Resolver

- [x] 1.1 Add the resolver with batched scoped lookups — c7c52f85d2
- [x] 1.2 Register it in attachments DI — c7c52f85d2
- [x] 1.3 Unit tests incl. two-organization isolation — c7c52f85d2

### Phase 2: Docs and spec

- [x] 2.1 Docs page on reference_exists and resolvers — 232d52d353
- [x] 2.2 Spec changelog entry — 232d52d353

### Phase 3: Review — principal-aware access

- [x] 3.1 Add optional principal to the resolver scope and forward it from the runners — e276ab4253, 568449fdbd
- [x] 3.2 Apply the attachment read check in the resolver, with tests — e276ab4253, 568449fdbd
- [x] 3.3 Update docs, spec and plan — e276ab4253, 568449fdbd
