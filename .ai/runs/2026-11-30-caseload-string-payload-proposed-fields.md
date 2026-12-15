# Show the proposed value in Caseload for encrypted proposal payloads

## Goal

Caseload shows what an agent proposes (for example `Stage: Discovery` under
"Proposed decision", and `Set stage` as the row headline) when the proposal
payload reaches the client as a decrypted JSON string.

## Scope

`agent_proposals.payload` is encrypted at rest. The decryptor returns entity
fields as raw strings and never parses them (issue #1810 follow-up), so
`GET /api/agent_orchestrator/proposals` returns `payload` as a JSON string.
`asProposalShaped` in
`packages/enterprise/src/modules/agent_orchestrator/components/proposalFactsData.ts`
accepts only objects, so `deriveProposedFields` returns `[]` and
`summarizeProposalActions` returns `null`. The option list and rationale
already resolve the string through `proposalPayloadSource`.

Fix: resolve the value through `proposalPayloadSource` inside
`asProposalShaped`.

Non-goals: changing the decryptor, the API response shape, or the option list.

## Implementation plan

### Phase 1: Parse string payloads in the facts helpers

1.1 Resolve the payload through `proposalPayloadSource` in `asProposalShaped`, with string-payload regression tests.

### Phase 2: Review fixes

2.1 Resolve string payloads in declared payload facts and the task proposal card reasoning.

## Risks

`deriveReasoning` now also reads a rationale from a run-input value that is a
JSON string. `deriveFactsFromInput` is unchanged because it handles strings
before calling the helper. Ciphertext and empty strings still resolve to nothing.

## Progress

PR: #11259

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Parse string payloads in the facts helpers

- [x] 1.1 Resolve the payload through `proposalPayloadSource` in `asProposalShaped`, with string-payload regression tests. — cb61e97763

### Phase 2: Review fixes

- [x] 2.1 Resolve string payloads in declared payload facts and the task proposal card reasoning. — 87ebdc1888
