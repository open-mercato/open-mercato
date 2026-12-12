# Custom integrity checker example and output-integrity docs

Source: PR #9648 coverage audit, feature row 36 ("Custom integrity rules"), gap C-12.

## Goal

Give `registerIntegrityChecker` a real caller and document output-integrity rules:
the `support.policy_check` example agent gains a `custom` rule backed by a
registered checker, its README explains it, and `apps/docs` gets an
output-integrity page covering every rule kind.

## Scope

- `apps/mercato/src/modules/agent_examples/` — checker, rule, registration, tests, README.
- `apps/docs/docs/framework/ai-assistant/output-integrity.mdx` + sidebar + link from `agents.mdx`.
- No change to the agent_orchestrator contract (`registerIntegrityChecker`, rule schema, pipeline).

## Implementation Plan

### Phase 1: Example checker

- 1.1 Add `agent_examples.policy_finding_confidence` checker (flags findings below `config.minConfidence`), an idempotent registration helper, the `custom` rule in `policyCheckIntegrity`, the registration call in `ai-agents.ts`, and unit tests.

### Phase 2: Docs

- 2.1 README "Output integrity" section covers the `custom` rule.
- 2.2 New `output-integrity.mdx` docs page, sidebar entry, link from `agents.mdx`.

## Risks

- The checker registry is a module-level Map. Registering next to `defineAgent` keeps the checker in the same module graph as the agent registry; a missing checker blocks the run with `checker_missing` (fail closed).
- `registerIntegrityChecker` throws on a duplicate id, so the example guards registration.

## Progress

PR: #11379

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Example checker

- [x] 1.1 Add the custom checker, rule, registration and tests — ff2d1cae24

### Phase 2: Docs

- [x] 2.1 Document the custom rule in the example README — 700c3e6ba3
- [x] 2.2 Add the output-integrity docs page — 4ba7a4ae41
