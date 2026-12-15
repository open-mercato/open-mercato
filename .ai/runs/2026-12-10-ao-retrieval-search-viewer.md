# Execution Plan: Pass `viewer` to `searchService.search()` in Agent Orchestrator `ContextResolver`

**Slug:** `ao-retrieval-search-viewer`
**Branch:** `fix/ao-retrieval-search-viewer`
**Base:** `main`
**Source doc:** `.ai/specs/2026-11-21-row-aware-search-authorization.md` (and `.ai/specs/enterprise/agent-orchestrator/2026-10-21-agent-invocation-access-and-identity-binding.md`)

## Goal

Pass a least-privilege `SearchViewer` from Agent Orchestrator's `ContextResolver` and `NativeAgentRunner` into `readRetrievalSource` → `searchService.search(...)` so per-record visibility-filtered search entities (such as `attachments:attachment_document_section`) return authorized hits under the run's effective ACL (`runAs` + `toolAcl: 'intersect'`), while remaining fail-closed whenever caller identity is absent.

## Scope

- `packages/enterprise/src/modules/agent_orchestrator/lib/context/retrievalSource.ts`:
  - Add optional `viewer?: SearchViewer` (from `@open-mercato/shared/modules/search`) to `RetrievalScope` and `SearchServiceLike`.
  - Forward `viewer` to `searchService.search(...)`, defaulting `viewer.container` to the DI container when omitted.
  - When `viewer` is supplied and `searchIndexer` is registered, enforce coarse entity-level ACL narrowing (`resolveReadableEntityTypes` + `filterSearchResultsByEntityAccess` from `@open-mercato/shared/lib/search/entityAccess`) so retrieval never bypasses entity `aclFeatures` (e.g. `attachments.view` on unprotected partitions).
- `packages/enterprise/src/modules/agent_orchestrator/lib/context/retrievalViewer.ts` (new helper):
  - Build a least-privilege `SearchViewer` from `ContextViewerInput` (`userId`, `invoker`, `runAs`, `effectiveAcl`, `agentEntry`), resolving effective ACL via `resolveEffectiveToolAcl` when not pre-supplied.
  - Wrap `viewer.container` so `rbacService` reads (`loadAcl`, `loadAclWithEntityManager`, `getEffectiveFeatures`, `getGrantedFeatures`, `getGrantedFeaturesWithEntityManager`, `userHasAllFeatures`, `userHasAllFeaturesWithEntityManager`) clamp the viewer subject's grants to the effective run ACL (`caller ∩ principal` in `intersect` mode; superadmin collapsed when intersected).
  - Return `undefined` (fail-closed) whenever caller identity is missing/empty or effective ACL resolution fails.
- `packages/enterprise/src/modules/agent_orchestrator/lib/context/contextResolver.ts` & `index.ts`:
  - Add additive optional `viewer?: SearchViewer` and `viewerContext?: ContextViewerInput` to `AssembleInput` and `RetrieveScope`.
  - Resolve `viewer` and pass it into `readRetrievalSource` in both `assemble()` and `retrieve()`.
- `packages/enterprise/src/modules/agent_orchestrator/lib/runtime/nativeAgentRunner.ts`:
  - Resolve `resolveEffectiveToolAcl` prior to `ContextResolverImpl.assemble()` and pass `viewerContext` (including `effectiveAcl`, `runAs`, `invoker`, `userId`, `agentEntry`).
- `packages/enterprise/src/modules/agent_orchestrator/__tests__/`:
  - Add unit tests covering `readRetrievalSource`, `buildRetrievalSearchViewer`, `ContextResolverImpl.assemble()` / `retrieve()`, `toolAcl: 'intersect'` + `runAs` RBAC clamping, missing-identity fail-closed behavior, real `filterVisibleDocumentSections` visibility behavior, and `NativeAgentRunner` wiring.
- `packages/search/AGENTS.md`:
  - Update the single line noting that agent context retrieval passes no viewer to clarify it passes `viewer` when a caller identity is present and fails closed otherwise.

## Non-goals

- No database migrations or schema changes.
- No breaking changes to `RetrievalScope`, `SearchServiceLike`, `AssembleInput`, or `RetrieveScope` (`viewer` / `viewerContext` are strictly optional).
- Do not modify `NativeAgentRunner` loop `AbortSignal` or `repair retry` handling.
- Do not add a direct package dependency from `@open-mercato/enterprise` on `@open-mercato/search`.

## Risks

- Moving `resolveEffectiveToolAcl` before context assembly in `NativeAgentRunner`: if `principal.required: true` and `runAs` is missing, the run fails earlier (before reading context sources) with the same `AgentPrincipalMissingError` and `failRun` call. Existing tests will be verified.
- `filterResults` hooks query `rbacService` on `viewer.container` directly by `auth.sub`; clamping `rbacService` on the viewer container proxy prevents `intersect` mode from escalating via raw DB RBAC lookups while preserving organization-scope checks.

## Implementation Plan

### Phase 1: Wire `viewer` through retrieval source, context resolver, and native runner

- **1.1** Update `retrievalSource.ts` with optional `viewer?: SearchViewer`, pass it to `searchService.search(...)`, and enforce coarse entity-ACL narrowing when `searchIndexer` is registered.
- **1.2** Add `retrievalViewer.ts` and update `contextResolver.ts` + `lib/context/index.ts` to build and forward least-privilege `viewer` in `assemble()` and `retrieve()`.
- **1.3** Update `nativeAgentRunner.ts` to resolve `resolveEffectiveToolAcl` before context assembly and pass `viewerContext` to `ContextResolverImpl.assemble()`.

### Phase 2: Tests and documentation

- **2.1** Add comprehensive unit tests for retrieval viewer forwarding, coarse ACL narrowing, `intersect` + `runAs` clamping, fail-closed missing identity, document section visibility filtering, and `NativeAgentRunner` wiring; update `packages/search/AGENTS.md`.

## Progress

PR: #12214

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Wire `viewer` through retrieval source, context resolver, and native runner

- [x] 1.1 Add optional `viewer` to `RetrievalScope` and enforce entity ACL in `readRetrievalSource` — db5ad128bd
- [x] 1.2 Build least-privilege `SearchViewer` and wire through `ContextResolver` — b58b5a299b
- [x] 1.3 Resolve effective tool ACL before context assembly in `NativeAgentRunner` — f230381473

### Phase 2: Tests and documentation

- [x] 2.1 Add unit tests and update search AGENTS.md note — f6d41c27d8
- [x] Post-review fix: reuse allowlisted `toolAclGrantIntersection`, fix wiring ACL mock, add `reportError` and org-scope guard in `readRetrievalSource` — 559a300641, c6709566d0
- [x] Post-review integration coverage: add real `SearchService` + `filterVisibleDocumentSections` + effective-ACL Jest integration test (`apps/mercato/src/__tests__/agent-orchestrator-retrieval-visibility.test.ts`) and live PostgreSQL Playwright spec (`TC-AGENT-RETRIEVAL-001-search-viewer-authorization.spec.ts`) covering allowed same-org, denied same-org, other-org, omitted viewer, missing `attachments.view`, and `superadmin` + narrow `runAs` (`toolAcl: 'intersect'`) in both `retrieve()` and `assemble()`
