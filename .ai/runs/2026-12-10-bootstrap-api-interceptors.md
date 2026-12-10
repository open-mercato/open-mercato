# Apply module API interceptors in Node bootstrap

Source doc: .ai/specs/implemented/SPEC-041e-api-interceptors.md

## Goal

Apply registered module API policies consistently in the application and its standalone tool processes.

## Scope

Use the existing generated API interceptor registry in the shared Node bootstrap and keep complete conditions when reading legacy advanced filters. Keep the existing route and filter contracts, module discovery format, dependencies, and MCP authentication.

## Implementation Plan

### Phase 1: Registry loading and filter handling

1.1 Load and register generated API interceptors in Node bootstrap. Test registry loading, registration, and error handling with an isolated app fixture.

1.2 Preserve complete conditions in bounded legacy filter parsing. Verify accepted input and existing compatibility coverage.

### Phase 2: Verification and review

2.1 Run the configured local gate and focused regression checks.

2.2 Verify the branch through independent review and record the results on the draft PR.

## Risks

The Node bootstrap loads server-side module interceptor imports. Verify the generated app registry can load in Node and that registry errors prevent startup with a partial policy set. Older generated fixtures may omit the registry.

## Progress
PR: #12088

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Registry loading and filter handling

- [x] 1.1 Load and register generated API interceptors in Node bootstrap. — 87a00895ef
- [x] 1.2 Preserve complete conditions in bounded legacy filter parsing. — f5fee19013

### Phase 2: Verification and review

- [x] 2.1 Run the configured local gate and focused regression checks. — 14b67ce33b2c4c194f2ea05aa8c008648940b08f
- [x] 2.2 Verify the branch through independent review and record the results on the draft PR. — 2e71f0da46c4d93b5ddd54ab4f4f509fc559c662

- [x] Post-review fix — validate manifest definitions and exercise the generated policy through an API-backed MCP tool — 4ac2bd0cf9

The first complete local gate passed at the initial implementation head. Independent review requested nested manifest validation and a standalone MCP test. Both landed in the follow-up commit. The independent re-review approved the follow-up head.
