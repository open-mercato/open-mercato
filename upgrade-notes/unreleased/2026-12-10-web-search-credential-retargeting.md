---
pr: 9438
spec: .ai/specs/enterprise/2026-07-11-agent-web-search-tool.md
---

## Web-search credentials must be re-entered when URLs change (#9118)

`PUT /api/agent_orchestrator/web-search/settings` now returns HTTP 400 when an adapter URL changes while any secret still contains the masked unchanged placeholder. This includes adding or removing an explicit URL, since omission can select a different built-in default. Clients must replace every masked secret with a fresh value or explicitly remove it before retargeting. Saves to unchanged destinations continue preserving hidden credentials.

Operators should review previous web-search destination changes and rotate credentials that may have been sent to an untrusted host. Existing credentials and destinations are not rewritten or rotated automatically. Startup, environment variables, configuration structure and database schema are unchanged; saving a changed destination now requires explicit credentials. See the [migration record](../../.ai/specs/enterprise/2026-07-11-agent-web-search-tool.md#credential-retargeting-protection-9118). Deprecation Protocol steps 1–3 were [waived by @kmrosiek](https://github.com/open-mercato/open-mercato/pull/9438#issuecomment-7583965661) under the Emergency Security Exception.
