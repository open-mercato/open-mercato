---
title: "Agent Orchestrator: UI-defined agent authoring APIs, commands, ACL, and cockpit UI"
module: agent_orchestrator
date: 2026-12-29
---

## What changed

1. **New `source: 'ui'` value and sensitive-field redaction on agent endpoints:**
   - `GET /api/agent_orchestrator/agents` and `GET /api/agent_orchestrator/agents/:id` extend `source` from `'code' | 'file'` to `'code' | 'file' | 'ui'` and include optional `version`, `stale`, `staleReason`, and `instructionsRedacted` fields for UI-defined agents.
   - `GET /api/agent_orchestrator/agents` omits `sampleInput` for `source === 'ui'` agents.
   - `GET /api/agent_orchestrator/agents/:id` redacts `instructions` (`instructions: ''`, `instructionsRedacted: true`) and omits `sampleInput` for `source === 'ui'` unless the caller holds `agent_orchestrator.agents.author`.
   - `agentDefinitionActionLogRedactor` masks `instructions`, `sampleInput`, and `sample_input` in audit-log list responses and CSV/JSON exports for viewers lacking `agent_orchestrator.agents.author`.
2. **New authoring APIs, commands, and ACL feature:**
   - Adds `agent_orchestrator.agents.author` in `acl.ts` (`superadmin` and `admin` already carry `agent_orchestrator.*`; default-OFF for `employee`, `operator`, and `engineer`).
   - Adds `/api/agent_orchestrator/agent-definitions/**` CRUD, `publish`, `archive`, and `catalog` endpoints with single-organization enforcement (`400 organization_scope_required`), required optimistic-lock headers (`428 agent_definition_version_required` / `409 optimistic_lock_conflict`), fail-closed tool/skill/feature anti-escalation, and `atomicReplay: true` command undo/redo.
   - Adds optional `lifecycle: 'published' | 'draft'` on `POST /api/agent_orchestrator/agents/:id/run` (requiring `agents.author` for `'draft'`; rejected with `403` on the external agent-token door) and rejects rerunning `'draft'` runs with `409 agent_run_draft_cannot_rerun` on `POST /api/agent_orchestrator/runs/:id/rerun`.
3. **Cockpit authoring UI & Playground/Traces draft support:**
   - Adds `/backend/agents/new` and `/backend/agents/[id]/edit` authoring pages with Hybrid OUTCOME editor (Visual Field Builder + managed proposal envelope + live JSON Schema tab), `ToolPickerDrawer`, `Skills`, `allowedActions`, and `FACTS`.
   - Adds draft dry-run support (`?agent=custom.<slug>&lifecycle=draft`) in `/backend/playground` and a `Draft` source filter/badge in `/backend/traces`.

## Action required

- Existing tenants upgrading from earlier releases should run `yarn mercato auth sync-role-acls` if they want `superadmin`/`admin` role grants refreshed or explicitly grant `agent_orchestrator.agents.author` to custom authoring roles.
- Consumers performing exhaustive switches on `source` from `GET /api/agent_orchestrator/agents` or `GET /api/agent_orchestrator/agents/:id` must handle `'ui'`.
