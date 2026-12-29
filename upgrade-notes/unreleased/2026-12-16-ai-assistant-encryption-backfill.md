---
pr: 9011
---

## Backfill `ai_assistant` encryption maps for existing tenants (#9011)

Database migration `Migration20261108000000_ai_assistant_encryption_backfill` automatically installs the three `ai_assistant` encryption maps (`ai_assistant:ai_chat_message`, `ai_assistant:ai_chat_conversation`, `ai_assistant:ai_pending_action`) for existing active encryption scopes during the normal migrate-before-deploy upgrade (#7644).

- Preserves custom field rules, skips scopes without active encryption maps, and is forward-only.
- Does not rewrite historical data: rows written before the maps existed remain plaintext (still readable) until rewritten, or until `yarn mercato entities rotate-encryption-key --tenant <tenantId>` encrypts them.
