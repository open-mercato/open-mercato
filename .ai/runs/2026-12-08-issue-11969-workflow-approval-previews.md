# Workflow approval previews

Adopted by `om-auto-continue-pr` from PR #12000 on 2026-12-08. Issue #11969 describes both the workflow tools and the generic Pending AI actions fallback.

The workflow authoring tools already expose scoped previews. The remaining work is to give the existing approval detail page a localized message and a bounded list of submitted, schema-declared parameter names when a detailed preview is unavailable. Raw argument values and dynamic parameter names stay server-side.

The optional response field on the detail endpoint is additive. The MCP exposure and audit specification documents the existing approval boundary and compatibility rules.

## Progress

### Phase 1 — Pending action preview

- [x] 1.1 Add workflow create, update and dry-run previews — 3c3333e003
- [x] 1.2 Add the localized generic fallback and regression coverage — 53e5ce4ac6
- [ ] 1.3 Record final validation
