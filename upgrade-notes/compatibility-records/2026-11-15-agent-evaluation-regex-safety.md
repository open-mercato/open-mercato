---
kind: compatibility-record
---

## Agent evaluation regex safety (2026-11-15, #9160)

STABLE assertion configuration and verdict semantics change with the switch to RE2. Retaining the backtracking matcher as a compatibility bridge would preserve the shared-process denial of service. A named human maintainer’s dated waiver of steps 1–3 remains pending in PR #9581.

[Migration and compatibility details](../../.ai/specs/enterprise/agent-orchestrator/next/2026-07-19-agent-eval-workbench-and-gate.md#migration--backward-compatibility).
