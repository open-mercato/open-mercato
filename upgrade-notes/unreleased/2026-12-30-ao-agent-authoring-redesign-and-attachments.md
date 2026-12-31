---
spec: .ai/specs/enterprise/agent-orchestrator/2026-12-24-ui-defined-agents.md
pr: 15069
---

## Agent Orchestrator: Orb-centric agent authoring workspace, UI-agent input attachments, and authoring catalog metadata (#15069)

Database migration included (`Migration20261230180000_agent_definition_attachments.ts`).

1. **Native input attachments for UI-defined agents (`agent_definitions`):**
   - Adds nullable `accepted_media_types` (`jsonb`) and `attachment_limits` (`jsonb`) columns to `agent_definitions` (default `null`, preserving fail-closed rejection of `__files` attachments on existing definitions).
   - `POST /api/agent_orchestrator/agent-definitions` and `PUT /api/agent_orchestrator/agent-definitions/:agentId` accept optional `acceptedMediaTypes` (`Array<'image' | 'pdf' | 'file'>`) and `attachmentLimits` (narrowing deployment ceilings). `compileAgentDefinition` validates limits, appends `UNTRUSTED_ATTACHMENT_INSTRUCTION` when attachments are enabled, includes both fields in `definitionHash` only when set, and `NativeAgentRunner` passes `acceptedMediaTypes` into `defineAiAgent`.
   - `GET /api/agent_orchestrator/agent-definitions/:agentId` returns `acceptedMediaTypes` and `attachmentLimits` on definition records.
2. **Additive `/api/agent_orchestrator/agent-definitions/catalog` response fields:**
   - Tools and skills now include optional `estimatedTokens`.
   - Provider models now include optional `tags`, `inputModalities`, and `pricing` (`{ inputPerMillionUsd, outputPerMillionUsd }`).
   - Adds optional top-level `availableFeatures` (caller-permitted ACL features for the Access picker) and `attachmentLimits` (`{ defaults, ceilings }`).
3. **Redesigned cockpit authoring UI (`/backend/agents/new` and `/backend/agents/[id]/edit`):**
   - Replaces the legacy stacked-cards editor (`IdentityAndToolsSection`, `SkillsActionsModelSection`, and `ToolPickerDrawer`) with the 10-slot orb-centric workspace (`AgentStageRing`, `AgentOrbCanvas`, and dedicated slot inspectors including inline `ToolsInspector`, `AttachmentsInspector`, `ModelInspector` with `reasoningEffort` and advanced parameters, `AccessInspector`, and inline `Save & Test` / `Test draft` runner).
   - Updates `OutcomeSchemaEditor` props: replaces `onVisualValidityChange` with controlled `pendingVisualFields` and `onPendingVisualFieldsChange` so invalid visual fields are preserved across slot switches.
4. **Action required:**
   - Run database migrations (`yarn db:migrate`) in deployments using Enterprise `agent_orchestrator` so `agent_definitions.accepted_media_types` and `agent_definitions.attachment_limits` are added before creating or updating UI-defined agents.
