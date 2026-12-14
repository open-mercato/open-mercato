---
spec: .ai/specs/enterprise/2026-12-10-elevenlabs-voice-agents-integration.md
---

## Agent orchestrator: external agent runtimes

The agent orchestrator can now run an agent on an external, hosted runtime (for example a voice agent platform). A
provider package registers an `AgentRuntimeRunner` with `registerAgentRuntimeRunner()` from
`@open-mercato/enterprise/modules/agent_orchestrator/lib/runtime/runnerRegistry`, and an agent opts in with
`defineAgent({ runtime: 'external', externalRunner: '<key>', ... })`. Nothing changes for agents that do not opt in.

**Widened unions (additive).** Code that switches exhaustively over these types needs a new branch:

- `AgentRunStatus` gains `waiting_external` (the run was handed to the external runtime and waits for its result).
  Run list filters (`GET /api/agent_orchestrator/runs?status=`) accept it.
- `AgentResult` gains `{ kind: 'pending', runId, externalRunId, expiresAt }`. Only `agentRuntime.run()` returns it, and
  only for an external-runtime agent. `AgentSettledResult` names the union without it.
- The workflow bridge outcome (`InvokeAgentForWorkflowOutcome`) gains `{ kind: 'pending'; runId; expiresAt? }`,
  returned only when the INVOKE_AGENT call is `deferrable`.

**New refusal codes** (raised before any run row or provider call): `external_runner_unavailable` (no package registered
the agent's runner) and `external_runtime_not_deferrable` (an inline workflow path or a nested delegation cannot wait
for the outcome). Eval suite replays of an external agent fail with `model_replay_unsupported_runtime`.

**New DI keys:** `agentRuntimeRunnerRegistry`, `agentExternalRunService` (`complete`, `fail`, `cancel`, `progress`,
`findByExternalRunId`). **New queue/worker:** `agent-external-run-expiry`, scheduled every minute (system scope) when the
scheduler module is present; it fails waiting runs past their deadline with `external_timeout`. **New subscriber:**
cancelled workflow instances cancel the external runs they wait on.

**New UI extension spots:** `agent_orchestrator.agent.detail:tabs`, `agent_orchestrator.run.detail:sections`,
`agent_orchestrator.playground:panels`. The agents list/detail API responses gain an `externalRunner` field (null for
other runtimes).

**Database migration (additive).** `Migration20261214120000_external_run_columns` adds nullable `external_runner`,
`external_expires_at` and `external_claimed_at` to `agent_runs` plus the partial index `agent_runs_external_sweep_idx`
(`(status, external_expires_at) where external_runner is not null`). Run `yarn db:migrate`; no backfill, existing rows
keep null. The sweeper also fails external runs left `running` more than 5 minutes after their settlement claim with
`external_settlement_interrupted`, and the external tool gateway refuses calls past `external_expires_at` with
`run_not_active`.
