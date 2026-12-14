# Document Review (enterprise) — Agent Guidelines

Enterprise module `document_review` adds text-anchored review findings, review playbooks, the AI reviewer contract and the review assistant to the OSS `documents` module. Spec: `.ai/specs/enterprise/2026-11-11-documents-ai-review-findings.md`.

## Always

- Keep every review-specific concept (findings, playbooks, rules, review UI, AI tools/agents, workflow command) in this module; `documents` exposes only generic extension points.
- Reach the editor through the documents workspace spot `detail:documents.document:workspace` (`widgets/injection/document-review-workspace`) and its `contribute()` API; memoize the contribution so a host re-render never re-contributes.
- Register editor decorations on the live editor (`ensureFindingDecorationsPlugin` → `editor.registerPlugin`), never by adding Tiptap extensions to the documents editor.
- Keep anchors aligned through the documents content rebuild hook registered in `di.ts` (`registerDocumentContentRebuildHook`).
- Guard undo of every finding command with `buildArchivedUndoGuard` from `@open-mercato/documents/modules/documents/commands/interceptors`.
- Reference documents by plain `document_id` uuid columns; never add an ORM relation to `Document`.

## Never

- Never import this module from `packages/documents` or any OSS package.
- Never write document content on the server for a finding; Apply is a client-side Tiptap transaction.

## Validation Commands

```bash
yarn workspace @open-mercato/enterprise typecheck
cd packages/enterprise && npx jest --config jest.config.cjs src/modules/document_review
```
