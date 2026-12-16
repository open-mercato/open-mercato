---
pr: 12786
---

## AI assistant encryption map backfill for existing tenants (#12786, supersedes #9011, closes #7644)

Migration `Migration20261108000000_ai_assistant_encryption_backfill` automatically installs the three legacy `ai_assistant` encryption maps (`ai_assistant:ai_chat_message`, `ai_assistant:ai_chat_conversation`, and `ai_assistant:ai_pending_action`) for pre-existing active encryption scopes during normal migrate-before-deploy upgrades.

- Preserves any existing scoped custom field rules in `encryption_maps.fields_json`.
- Skips tenants/organizations without active encryption maps (`is_active = true and deleted_at is null`).
- Forward-only (`down()` does not remove security configuration).
- Does not rewrite historical rows: rows written before the maps existed remain readable in plaintext until rewritten or rotated with `yarn mercato entities rotate-encryption-key --tenant <tenantId>`.
