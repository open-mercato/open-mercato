---
title: "Agent Orchestrator: UI-defined agent definitions entity, draft run source, and scoped OSS seams"
module: agent_orchestrator
date: 2026-12-28
---

## What changed

1. **New `agent_definitions` table (`AgentDefinition`):**
   - Adds a stacked MikroORM migration creating `agent_definitions` with four indexes (`agent_definitions_scope_agent_version_uq`, `agent_definitions_one_published_uq`, `agent_definitions_one_draft_uq`, and `agent_definitions_org_lifecycle_idx`).
   - Encrypts `instructions` and `sample_input` at rest via `defaultEncryptionMaps` (`agent_orchestrator:agent_definition`), declares `agent_orchestrator.agent_definitions` (`agentDefinitionsPrivacyHandler`) in `privacy.ts`, and adds explicit narrow `allowFields` in `data-exit.ts` (omitting `instructions` and `sample_input`).
2. **Draft dry-run isolation (`'draft'` source):**
   - Widens `AgentRunSource`, `AgentProposalSource`, `RunSource`, and `TraceCaptureRunSource` from `'runtime' | 'eval'` to `'runtime' | 'eval' | 'draft'` and adds optional `lifecycle?: 'published' | 'draft'` to `AgentRunCtx`.
   - `commands/dispose.ts` now rejects every non-`'runtime'` proposal (both `'eval'` and `'draft'`) with `422`.
   - `enqueueSampledLiveJudge` now skips every non-`'runtime'` run source, and `OTEL_EXPORT_DEFAULT_SOURCES` continues exporting only `['runtime', 'eval']` by default.
3. **Additive OSS seams:**
   - `@open-mercato/ai-assistant`: adds optional server-only `agentDefinition?: AiAgentDefinition` to `RunAiAgentObjectInput`, `ResolveAiAgentToolsInput`, and `AgentPolicyCheckInput` so org-scoped UI agents execute without mutating the process-global `agentsById` map.
   - `@open-mercato/core` (`workflows`): adds optional trailing `scope?: { tenantId?: string | null; organizationId?: string | null }` to `AgentWorkflowBridge.listAgentOutcomeContracts(scope?)` and `listAgentAccessRequirements(scope?)`, plus per-request scoped contract helpers (`loadWorkflowAgentOutcomeContracts`, `createServerOutputContractResolver`). Existing zero-argument / unscoped callers continue receiving static-only agents.

## Action required

- Run database migrations (`yarn db:migrate`) during deployment to create the `agent_definitions` table and indexes.
- Consumers performing exhaustive checks on `AgentRunSource` / `AgentProposalSource` / `TraceCaptureRunSource` should handle `'draft'`.
