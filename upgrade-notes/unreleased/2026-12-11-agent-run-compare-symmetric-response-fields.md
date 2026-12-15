---
pr: 12235
spec: .ai/specs/enterprise/agent-orchestrator/2026-10-21-agent-run-observability-full-fidelity.md
---

## `GET /api/agent_orchestrator/runs/[id]/compare` symmetric response fields (#12235)

**Additive extension with deprecation bridge; no breaking change in 0.11.x.** No database migration.

`GET /api/agent_orchestrator/runs/[id]/compare` now returns run-level metrics and economics deltas (`metrics`), per-side request/response content status (`left.content.{request,response}`, `right.content.{request,response}`), final output source (`left.outputSource`, `right.outputSource`), final output diff (`diff.output`), and grouped request/response diffs (`diff.request.{systemPrompt,messages,tools}`, `diff.response.{text,toolCalls,object?,finishReason}`).

The legacy fields remain populated as backward-compatible bridges in `0.11.x` and are **deprecated** with **earliest removal: `0.12.0`**:

- `left.contentStatus` / `right.contentStatus` → read `left.content.request` / `right.content.request` (and `.response` for captured model responses).
- `diff.systemPrompt`, `diff.messages`, `diff.tools` → read `diff.request.systemPrompt`, `diff.request.messages`, `diff.request.tools`.

External API consumers should migrate to the symmetric fields before upgrading to `0.12.0`.
