---
pr: 14711
---

## Agent proposal workflow handoff narrows to the approved option (#14711 / #14659)

No database migration.

- **Workflow authors and custom agent integrators (`@open-mercato/enterprise`, `agent_orchestrator`):** When an agent proposal is `approved`, `edited`, or `auto_approved`, the `proposalPayload` handed to the workflow (across human disposition resume, inline/queued auto-approval, and external-runtime deferred completion) now narrows `proposalPayload.options` to the single chosen option (`options[0]`), while preserving top-level custom fields on `proposalPayload` and keeping all original options on the persisted `agent_proposals` database row for audit.
- Existing workflow mappings that read `context.proposalPayload.options.0` now execute the approved, edited, or auto-approved option instead of always applying the model's first option. Any workflow that previously indexed unchosen alternatives (`options.1`, etc.) from the post-disposition context will no longer find them there; read `agent_proposals` directly if you need to inspect rejected alternatives.
- Workflows also receive the additive `selectedOptionId` field in the resume signal payload, default `INVOKE_AGENT` context patch, and `outputMapping` envelope (`kind`, `disposition`, `agentId`, `proposalId`, `selectedOptionId`, `proposalPayload`) whenever an option is chosen (`approved`, `edited`, or `auto_approved`). Rejected proposals omit `selectedOptionId` and leave `proposalPayload` unchanged.
- Duplicate option IDs at or near the 100-character `PROPOSAL_OPTION_ID_MAX` boundary are now trimmed before appending numeric suffixes (`_2`, `_3`, ...) so every option retains a unique ID within the 100-character limit.
