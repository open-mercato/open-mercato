---
pr: 12615
spec: .ai/specs/enterprise/agent-orchestrator/2026-12-10-agent-cost-accounting-and-process-kpis.md
---

## Pricing override writes return the interceptor rejection status

Pricing override creation and retirement now preserve the HTTP status and response body supplied by command-interceptor rejections. Existing CRUD errors and interceptor errors without an explicit HTTP status retain their previous handling.
