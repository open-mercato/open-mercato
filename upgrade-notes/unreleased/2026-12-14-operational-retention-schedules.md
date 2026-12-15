---
spec: .ai/specs/GDPR/2026-11-16-operational-retention-pruners.md
---

## Operational data retention schedules and existing-installation upgrade action

No database migration required by `configs.register-retention-schedules` itself (individual owner modules ship their own concurrent index migrations).

- **Behaviour change (default retention windows):** Scheduled operational retention pruners now ship with documented default age windows. Unset or empty variables use the default, `0` disables the rule, and invalid values fall back to the default (logged once by variable name without logging the value):
  - `auth`: `sessions` (1 d, `OM_AUTH_SESSIONS_RETENTION_DAYS`), `password_resets` (1 d, `OM_AUTH_PASSWORD_RESETS_RETENTION_DAYS`).
  - `messages`: `message_access_tokens` (1 d, `OM_MESSAGES_MESSAGE_ACCESS_TOKENS_RETENTION_DAYS`).
  - `customer_accounts`: `customer_user_sessions` (1 d, `OM_CUSTOMER_ACCOUNTS_CUSTOMER_USER_SESSIONS_RETENTION_DAYS`), `customer_user_email_verifications` (1 d, `OM_CUSTOMER_ACCOUNTS_CUSTOMER_USER_EMAIL_VERIFICATIONS_RETENTION_DAYS`), `customer_user_password_resets` (1 d, `OM_CUSTOMER_ACCOUNTS_CUSTOMER_USER_PASSWORD_RESETS_RETENTION_DAYS`), `customer_user_invitations` (1 d after accepted/cancelled/expired, `OM_CUSTOMER_ACCOUNTS_CUSTOMER_USER_INVITATIONS_RETENTION_DAYS`).
  - `onboarding` (external package): `onboarding_requests` (`pending`/`expired`, 7 d after `expires_at`, `OM_ONBOARDING_ONBOARDING_REQUESTS_RETENTION_DAYS`; `completed` rows are preserved).
  - `webhooks` (external package): `webhook_deliveries` (`delivered`/`failed`/`expired`, 30 d, `OM_WEBHOOKS_WEBHOOK_DELIVERIES_RETENTION_DAYS`), `webhook_ingestions` (`processed`/`failed`/`duplicate`, 30 d, `OM_WEBHOOKS_WEBHOOK_INGESTIONS_RETENTION_DAYS`; `webhook_inbound_receipts` are preserved).
  - `integrations`: `integration_logs` (30 d, `OM_INTEGRATIONS_INTEGRATION_LOGS_RETENTION_DAYS`). Setting this below 30 days shortens the 30-day integrations analytics view.
  - `push_notifications`: `push_notification_deliveries` (`sent`/`failed`/`skipped`/`expired`, 30 d, `OM_PUSH_NOTIFICATIONS_PUSH_NOTIFICATION_DELIVERIES_RETENTION_DAYS`).
  - `query_index`: `indexer_error_logs` (30 d, `OM_QUERY_INDEX_INDEXER_ERROR_LOGS_RETENTION_DAYS`).
  - `progress`: `progress_jobs` (`completed`/`failed`/`cancelled`, 90 d after `finished_at`, parents deleted only once no child rows remain, `OM_PROGRESS_PROGRESS_JOBS_RETENTION_DAYS`).
  - `data_sync`: `sync_runs` (`completed`/`failed`/`cancelled`, soft-deleted included, 90 d, `OM_DATA_SYNC_SYNC_RUNS_RETENTION_DAYS`).
  - `sync_excel`: `sync_excel_uploads` and stored source files via attachments service (non-importing uploads without an active sync run, 30 d, `OM_SYNC_EXCEL_SYNC_EXCEL_UPLOADS_RETENTION_DAYS`).
  - `business_rules`: `rule_execution_logs` (30 d, `OM_BUSINESS_RULES_RULE_EXECUTION_LOGS_RETENTION_DAYS`).
  - `communication_channels`: `channel_ingest_dead_letters` (30 d delete, `OM_COMMUNICATION_CHANNELS_CHANNEL_INGEST_DEAD_LETTERS_RETENTION_DAYS`), `message_channel_links` (90 d clear of `channel_payload` on inbound links and non-`pending`/`queued` outbound links, `OM_COMMUNICATION_CHANNELS_MESSAGE_CHANNEL_LINKS_RETENTION_DAYS`).
  - `payment_gateways`: `gateway_transactions` (90 d clear of `gateway_metadata`, `client_secret`, `redirect_url` on `failed`/`cancelled`/`expired` rows, `OM_PAYMENT_GATEWAYS_GATEWAY_TRANSACTIONS_RETENTION_DAYS`).
  - `inbox_ops`: `inbox_emails` (90 d clear of `raw_text`, `raw_html`, `cleaned_text`, `thread_messages` on `processed`/`failed` emails with no `pending`/`partial` proposal, `OM_INBOX_OPS_INBOX_EMAILS_RETENTION_DAYS`).
  - `notifications`: `notifications` (90 d delete of `read`/`actioned`/`dismissed` by `created_at` and any status past `expires_at`, with cache invalidation, `OM_NOTIFICATIONS_NOTIFICATIONS_RETENTION_DAYS`).
  - `ai_assistant` (external package): soft-deleted `ai_chat_conversations` with participants and messages (30 d, `OM_AI_ASSISTANT_AI_CHAT_CONVERSATIONS_RETENTION_DAYS`), soft-deleted `ai_chat_messages` (30 d, `OM_AI_ASSISTANT_AI_CHAT_MESSAGES_RETENTION_DAYS`), resolved `ai_pending_actions` (`confirmed`/`cancelled`/`expired`/`failed`, 90 d, `OM_AI_ASSISTANT_AI_PENDING_ACTIONS_RETENTION_DAYS`), `ai_moderation_flags` (365 d, `OM_AI_ASSISTANT_AI_MODERATION_FLAGS_RETENTION_DAYS`). Existing `AI_AGENT_RUNS_RETENTION_DAYS` (30 d) and `AI_TOKEN_USAGE_EVENTS_RETENTION_DAYS` (90 d) remain unchanged.
  - `attachments`: unused `ai-chat-draft` uploads not referenced by any AI message or pending action and not reassigned elsewhere (30 d, `OM_ATTACHMENTS_AI_CHAT_DRAFTS_RETENTION_DAYS`).
  - `forms`: `forms_form_access_audit` (365 d, `OM_FORMS_FORMS_FORM_ACCESS_AUDIT_RETENTION_DAYS`), and `forms_form_submission` (per-form `retention_days` full erasure of all answers, revisions, uploads, and invitations; controlled by `OM_FORMS_SUBMISSION_RETENTION_ENABLED`, default `true`).
  - **Failed queue jobs:** `QUEUE_FAILED_JOB_RETENTION_HOURS` (default `168` h / 7 d; `0` keeps count-only retention) bounds BullMQ failed jobs and local `queue.corrupted.*.json` quarantine files via startup/hourly sweeps and `yarn mercato queue prune-failed [--queue <name> | --all] [--dry-run]`.
- **Operational impact to verify before upgrading:**
  - Pruned `webhook_deliveries` can no longer be manually redelivered.
  - Retrying a pruned `sync_runs` record returns `404`.
  - Failed outbound `message_channel_links` older than 90 days cannot be resent after `channel_payload` is cleared.
  - Forms that already have `retention_days` configured have all older submissions (including soft-deleted forms/submissions and previously sensitive-only anonymized rows) fully erased on the first run; set `OM_FORMS_SUBMISSION_RETENTION_ENABLED=false` beforehand if you need to pause scheduled submission erasure.
  - Once Phase 6 failed-job retention lands, failed queue jobs and local quarantine files older than 168 hours are removed (unacknowledged abandoned jobs are preserved by the sweep and CLI).
- **Action for existing installations (core modules):** New installations register daily `0 3 * * *` UTC system-scoped schedules during `seedDefaults`. Existing installations must run the `configs.register-retention-schedules` upgrade action (version `0.11.0`) — covering all 16 core modules (`auth`, `messages`, `customer_accounts`, `integrations`, `query_index`, `push_notifications`, `progress`, `data_sync`, `sync_excel`, `business_rules`, `communication_channels`, `payment_gateways`, `inbox_ops`, `notifications`, `attachments`, `forms`) — either from the backoffice upgrade banner when `@open-mercato/upgrade-actions` is enabled, or via CLI:
  ```bash
  yarn mercato upgrade_actions actions up \
    --action configs.register-retention-schedules \
    --version 0.11.0 \
    --tenant <tenantId> \
    --org <organizationId> \
    --allow-tenant-wide
  ```
  The action skips disabled core modules, no-ops cleanly if the `scheduler` module is not installed, is idempotent on re-run, and omits `isEnabled` so any schedule an administrator previously disabled remains disabled.
- **Action for existing installations (non-core packages):** When non-core package pruners are enabled on an existing installation, register each package's schedule via:
  ```bash
  yarn mercato seed:defaults --module webhooks
  yarn mercato seed:defaults --module onboarding
  yarn mercato seed:defaults --module ai_assistant
  ```
