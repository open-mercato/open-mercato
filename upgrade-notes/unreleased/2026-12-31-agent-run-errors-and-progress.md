---
spec: .ai/specs/enterprise/agent-orchestrator/2026-12-24-ui-defined-agents.md
---

## Agent run errors and live draft-test progress

**API clients of `POST /api/agent_orchestrator/agents/{id}/run` and
`/agent-api/agents/{id}/run`:**

- A model the provider no longer serves now answers `503` with
  `code: "provider_model_unavailable"` (previously `500 agent_run_failed`).
- `500 agent_run_failed` carries `reason` only when the LLM provider wrote the
  message. Other failures keep their detail in the server log.

`POST /agents/{id}/run` additionally accepts an optional `clientRunId` (UUID). A
native run then emits `agent_orchestrator.run.progress` events to the calling
user only.
