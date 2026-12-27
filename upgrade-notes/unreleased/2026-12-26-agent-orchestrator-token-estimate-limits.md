---
pr: 14410
---

## Tighter payload cap and per-user rate limit on `POST /api/agent_orchestrator/tokens/estimate` (#14410)

No database migration.

- `POST /api/agent_orchestrator/tokens/estimate` (`agent_orchestrator`, Pre-GA) now caps raw JSON bodies at **256 KiB** before parsing, rejects payloads longer than **20,000 characters** with HTTP `413` (previously `500,000`), and enforces a per-user rate limit (**30 requests / 60 seconds** by default, returning HTTP `429`; override with `RATE_LIMIT_AGENT_ORCH_TOKEN_ESTIMATE_POINTS`, `RATE_LIMIT_AGENT_ORCH_TOKEN_ESTIMATE_DURATION`, and `RATE_LIMIT_AGENT_ORCH_TOKEN_ESTIMATE_BLOCK_DURATION`).
- `countTokens()` in `@open-mercato/shared/lib/ai/token-count` now chunks long contiguous runs to keep runtime linear on pathological inputs and passes `disallowedSpecial: new Set()` so special token literals such as `<|endoftext|>` are counted as ordinary text instead of throwing.
