---
pr: 14332
spec: .ai/specs/2026-12-14-query-index-entity-exclusions.md
---

## Default query-index exclusions for join, log, interaction, and price-history entities (#14332, #14361)

No database migration.

- `query_index` now excludes **32 high-churn join, append-only price history, operational/log, webhook, technical token, scheduler, sync-cursor, and interaction entities** from `entity_indexes` and PostgreSQL `search_tokens` by default (`DEFAULT_EXCLUDED_QUERY_INDEX_ENTITY_TYPES` in `packages/core/src/modules/query_index/lib/entity-exclusions.ts`):
  - **CRM (7):** `customers:customer_deal_company_link`, `customers:customer_deal_person_link`, `customers:customer_deal_stage_transition`, `customers:customer_interaction`, `customers:customer_label_assignment`, `customers:customer_person_company_link`, `customers:customer_tag_assignment`
  - **Catalog / Sales / Resources append-only history & M:N join tables (6):** `catalog:catalog_price_history_entry`, `catalog:catalog_product_category_assignment`, `catalog:catalog_product_tag_assignment`, `catalog:catalog_product_variant_relation`, `resources:resources_resource_tag_assignment`, `sales:sales_document_tag_assignment`
  - **Audit, operational logs, webhooks, tokens, scheduler executions, sync cursors (19):** `ai_assistant:ai_agent_run_step`, `ai_assistant:ai_agent_run_tool_call`, `ai_assistant:ai_token_usage_event`, `audit_logs:access_log`, `audit_logs:action_log`, `business_rules:rule_execution_log`, `communication_channels:channel_ingest_dead_letter`, `communication_channels:message_channel_link`, `communication_channels:system_email_delivery`, `data_sync:sync_cursor`, `data_sync:sync_mapping`, `integrations:integration_log`, `integrations:sync_external_id_mapping`, `messages:message_access_token`, `payment_gateways:webhook_processed_event`, `scheduler:scheduled_job_execution`, `scheduler:scheduled_job_occurrence`, `shipping_carriers:carrier_webhook_processed_event`, `workflows:workflow_event`
- **`customers:customer_interaction` caveat:** Built-in CRM screens query `customer_interactions` directly, and `customers/search.ts` already disables search indexing for it. `QueryEngine` requests on `customers:customer_interaction` that request `cf:*` custom fields now fall back to `BasicQueryEngine`: pre-upgrade records that already have `search_tokens` continue matching encrypted `cf:*` `ilike` filters until ordinary per-record index maintenance (for example after an update) or an explicit purge removes those tokens. New records are not indexed, and maintaining an existing interaction also removes its old projection and tokens by default. Opt back in before updating records when encrypted custom-field filtering must remain available.
- **Additive `OM_QUERY_INDEX_ENTITY_BLOCKLIST` and `-module:entity` opt-out:** Setting `OM_QUERY_INDEX_ENTITY_BLOCKLIST` no longer wipes the built-in defaults. Plain `module:entity` entries add to the default set, while `-module:entity` entries opt a default-excluded entity back into indexing (applied left-to-right, last entry wins). `RESERVED_SYSTEM_ENTITY_TYPES` remain unconditional and cannot be opted back in.
- **Opting back into `customers:customer_interaction`:** If your deployment relies on indexed `cf:*` queries (including encrypted `cf:*` `ilike`) on `customers:customer_interaction`, set the same env var across app, workers, and CLI and rebuild its index:

  ```bash
  OM_QUERY_INDEX_ENTITY_BLOCKLIST=-customers:customer_interaction
  yarn mercato query_index rebuild --entity customers:customer_interaction --global
  ```

- **Reclaiming historical space on existing installations:** No destructive deletes run during migrations. To purge historical rows for all effectively excluded entities (defaults + env overrides + reserved `query_index:*` types) and reclaim PostgreSQL disk space while repopulating the Visibility Map:

  ```bash
  # Per tenant (or --all-tenants in a classified maintenance context):
  yarn mercato query_index search-tokens:purge --excluded --include-index --tenant <tenantId>
  ```

  ```sql
  VACUUM FULL search_tokens;
  VACUUM FULL entity_indexes;
  VACUUM search_tokens;
  VACUUM entity_indexes;
  ANALYZE search_tokens;
  ANALYZE entity_indexes;
  ```
