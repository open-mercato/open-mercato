---
pr: 9581
surface: Agent evaluation regex assertion configuration, verdicts and tool-name globs
classification: STABLE
waiver_by: pending
spec: .ai/specs/enterprise/agent-orchestrator/next/2026-07-19-agent-eval-workbench-and-gate.md
---

## Agent evaluation regex safety (2026-11-15, #9160)

Retaining the synchronous backtracking matcher as a compatibility bridge would let tenant-authored patterns continue to block the shared process during preview and scoring. The bounded RE2 matcher changes accepted patterns and verdicts. Rewrite incompatible assertions, preview both passing and failing outputs, and rerun affected gates before relying on aggregate results.

A named core team member’s dated waiver of steps 1–3 remains pending in PR #9581. See the [upgrade guide](../unreleased/2026-11-15-agent-evaluation-regex-safety.md) and [migration and compatibility details](../../.ai/specs/enterprise/agent-orchestrator/next/2026-07-19-agent-eval-workbench-and-gate.md#migration--backward-compatibility).
