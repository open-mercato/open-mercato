---
pr: 14354
---

## Agent Orchestrator evaluation and outcome fixes (#14354)

No database migration or configuration change is needed.

- Custom UI consumers constructing `EvalCaseRunRow` or `ProcessListRow` should supply the new nullable case-name/outcome fields. API responses add case names for database-backed evaluations; file-backed runs keep a null name.
- Evaluation assertion resolution now preserves active wildcard gates and lets a disabled agent-specific assertion suppress a wildcard warning. Research and artifact results without proposal confidence skip the confidence scorer; proposals and unknown result kinds still fail closed when confidence is missing.
- Legacy model-cost estimates use the built-in pricing snapshot. Trace estimates use the shared calculator for cache/reasoning tokens and keep `OM_AGENT_COST_CURRENCY` as a label without foreign-exchange conversion. Existing `OM_AGENT_MODEL_PRICING` overrides remain supported.
- Process list outcomes link to their available backend detail routes, and proposal disposition reasons are passed to workflow resume.
