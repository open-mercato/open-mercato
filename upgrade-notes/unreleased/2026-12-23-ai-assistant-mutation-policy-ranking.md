## AI assistant mutation-policy ranking and fail-safe `isDestructive` defaults (#13893)

No database migration.

Previously, `POLICY_RESTRICTIVENESS` ranked `destructive-confirm-required` stricter than `confirm-required`, allowing tenant overrides to disable approval for non-destructive writes on `confirm-required` agents. In addition, mutating tools that omitted `isDestructive` defaulted to non-destructive under `destructive-confirm-required`, and three delete-capable customer tools (`customers.manage_deal_activity`, `customers.manage_record_comment`, `customers.manage_record_activity`) were unmarked.

- **Corrected policy ranking (`read-only` < `confirm-required` < `destructive-confirm-required`):**
  - `POST /api/ai_assistant/ai/agents/:agentId/mutation-policy` now rejects `confirm-required` → `destructive-confirm-required` with `400 escalation_not_allowed` and allows tightening `destructive-confirm-required` → `confirm-required`.
  - **Stored overrides:** Existing database rows that stored `destructive-confirm-required` on a `confirm-required` agent are automatically clamped to `confirm-required` at runtime. `GET /api/ai_assistant/ai/agents/:agentId/mutation-policy` adds `effectivePolicy` and `overrideIgnored: true` for such rows, and the Agent Settings UI warns operators so they can clear the stale override.
- **Unmarked mutation tools default to destructive:**
  - Under `destructive-confirm-required`, any `isMutation: true` tool without `isDestructive` now requires confirmation instead of running directly.
  - Custom tool authors who intentionally want a non-destructive mutation tool to run without confirmation under `destructive-confirm-required` must explicitly declare `isDestructive: false` (or a predicate returning `false` for non-destructive inputs).
- **Customer delete-capable tools marked:**
  - `customers.manage_deal_activity`, `customers.manage_record_comment`, and `customers.manage_record_activity` now declare the same fail-safe `isDestructive` predicate as `customers.manage_deal_comment`, requiring confirmation on `delete` (and malformed inputs) under both `confirm-required` and `destructive-confirm-required`.
