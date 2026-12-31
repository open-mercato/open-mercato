export const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential)/

export const DENIED_TABLES: Readonly<Record<string, string>> = {
  api_keys: 'API key hashes and session secrets.',
  integration_credentials: 'Third-party integration credentials.',
  sessions: 'Staff login sessions.',
  password_resets: 'Staff password reset tokens.',
  customer_user_sessions: 'Customer portal sessions.',
  customer_user_password_resets: 'Customer password reset tokens.',
  customer_user_email_verifications: 'Customer email verification tokens.',
  user_mfa_methods: 'MFA secrets.',
  mfa_recovery_codes: 'MFA recovery code hashes.',
  mfa_challenges: 'Short-lived MFA challenges.',
  sudo_sessions: 'Sudo session tokens.',
  scim_tokens: 'SCIM bearer token hashes.',
  message_access_tokens: 'Message access tokens.',
  forms_encryption_key: 'Wrapped data-encryption keys.',
  enterprise_kms_bindings: 'Deployment-level Enterprise KMS binding metadata.',
  enterprise_kms_scopes: 'Enterprise KMS scope custody registry.',
  enterprise_kms_dek_envelopes: 'Wrapped Enterprise data-encryption key envelopes.',
  enterprise_kms_maintenance_checkpoints: 'Enterprise KMS maintenance and rewrap checkpoints.',
  channel_thread_tokens: 'Communication channel reply tokens.',
  record_locks: 'Ephemeral edit locks with lock tokens.',
  consent_subjects: 'Per-subject pseudonymization salts (destroying the salt implements Art. 17 consent erasure; never export salts).',
  onboarding_existing_account_notices: 'Deployment-wide email hash and notice throttling state without tenant ownership.',
  scheduler_trigger_heartbeats: 'Deployment-wide scheduler controller health state with no tenant ownership.',
  entity_translation_reindex_outbox: 'Operational search projection replay state, including dispatch tokens and delivery errors.',
  search_tokens: 'Derived search token index (rebuildable).',
  search_tokens_v2: 'Derived search token shadow backfill index (rebuildable).',
  search_tokens_legacy: 'Legacy derived search token index retained pending drop-legacy.',
  search_token_entity_types: 'Global search_tokens entity-type dictionary metadata.',
  search_token_fields: 'Global search_tokens field-name dictionary metadata.',
  search_token_backfill_state: 'Operational search_tokens backfill/rekey cursor state.',
}

/**
 * Derived search/index tables provisioned outside MikroORM entity metadata that
 * store only rebuildable projections of authoritative mapped tables.
 *
 * Applied strictly to unmapped tables (`entityId === null`, `moduleId === '_unmapped'`)
 * under `profile: 'gdpr_return'`; `standard` exports are preserved unchanged.
 */
export const DERIVED_UNMAPPED_TABLES: Readonly<Record<string, string>> = {
  vector_search: 'Derived pgvector search embedding index owned by @open-mercato/search (rebuildable via search reindex).',
}

/**
 * Exact physical unmapped legacy/optional-module tables retained by historical
 * migrations (retired pre-v0.3.4 catalog tables with no active entities/writers,
 * plus the operational `upgrade_action_runs` ledger created by `configs` when
 * optional `@open-mercato/upgrade-actions` is not enabled).
 *
 * Applied strictly by exact table name to unmapped tables (`entityId === null`,
 * `moduleId === '_unmapped'`) under `profile: 'gdpr_return'`; `standard` exports
 * are preserved unchanged, mapped entities are never bypassed, and pre-rename,
 * unknown, or newer unmapped tables fail closed as `unmapped_table_missing_projection`.
 */
export const LEGACY_UNMAPPED_TABLES: Readonly<Record<string, string>> = {
  catalog_product_options:
    'Retired pre-v0.3.4 catalog option table superseded by catalog_product_option_schemas (Migration20251119154651 removed FKs without dropping table; no active entity or writers).',
  catalog_product_option_values:
    'Retired pre-v0.3.4 catalog option value table superseded by catalog_product_option_schemas (Migration20251119154651 removed FKs without dropping table; no active entity or writers).',
  catalog_product_variant_option_values:
    'Retired pre-v0.3.4 catalog variant option value table superseded by catalog_product_variants.option_values (Migration20251119154651 removed FKs without dropping table; no active entity or writers).',
  catalog_product_relations:
    'Retired pre-v0.3.4 catalog product relation table superseded by catalog_product_variant_relations before release (Migration20251114145201; no active entity or writers).',
  upgrade_action_runs:
    'Operational upgrade-action ledger retained by configs Migration20251123174547 after extraction into optional @open-mercato/upgrade-actions (no personal data; exported via upgrade_actions:upgrade_action_run when that optional module is enabled).',
}

const PGVECTOR_TABLE_IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/
const PGVECTOR_STORAGE_COLUMNS = ['id', 'driver_id', 'entity_id', 'record_id', 'tenant_id', 'organization_id', 'checksum', 'embedding']
const PGVECTOR_RESERVED_TABLES: ReadonlySet<string> = new Set(['entity_indexes', 'custom_entities_storage'])

export function resolveConfiguredPgVectorTableName(env: NodeJS.ProcessEnv = process.env): string | null {
  const configured = env.SEARCH_PGVECTOR_TABLE?.trim()
  if (!configured) return null
  if (!PGVECTOR_TABLE_IDENTIFIER_PATTERN.test(configured)) return null
  if (Buffer.byteLength(`${configured}_embedding_idx`) > 63) return null
  if (PGVECTOR_RESERVED_TABLES.has(configured)) return null
  return configured
}

export function getDerivedUnmappedTableReason(
  tableName: string,
  columns: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (!PGVECTOR_STORAGE_COLUMNS.every((column) => columns.includes(column))) return null
  if (Object.prototype.hasOwnProperty.call(DERIVED_UNMAPPED_TABLES, tableName)) {
    return DERIVED_UNMAPPED_TABLES[tableName]
  }
  const configuredVectorTable = resolveConfiguredPgVectorTableName(env)
  if (configuredVectorTable && configuredVectorTable === tableName) {
    return 'Derived pgvector search embedding index configured via SEARCH_PGVECTOR_TABLE (rebuildable via search reindex).'
  }
  return null
}

export function getLegacyUnmappedTableReason(tableName: string): string | null {
  if (Object.prototype.hasOwnProperty.call(LEGACY_UNMAPPED_TABLES, tableName)) {
    return LEGACY_UNMAPPED_TABLES[tableName]
  }
  return null
}

export const DENIED_COLUMNS: ReadonlySet<string> = new Set([
  'archive_password',
  'password_hash',
  'secret',
  'secret_hash',
  'previous_secret',
  'webhook_secret',
  'client_secret',
  'client_secret_enc',
  'session_secret_encrypted',
  'credentials',
  'token',
  'token_hash',
  'token_prefix',
  'token_lookup_hash',
  'session_token',
  'session_token_hash',
  'key_hash',
  'code_hash',
  'otp_code_hash',
  'push_token',
  'token_snapshot',
  'upload_token_hash',
  'lease_token',
  'claim_token',
  'write_token',
  'attempt_token',
  'acceptance_token',
  'undo_token',
  'owner_token',
  'revision_token',
  'delivery_claim_token',
  // Rendered consent label digests are retained as internal evidence.
  'label_hash',
  'marketing_label_hash',
  'email_hash',
  'ip_hash',
  'external_email_hash',
  'attendee_email_hashes',
  'auto_promote_suppressed_hashes',
  'pending_write_hash',
  'recipient_hash',
  'primary_phone_digits_hash',
  'primary_email_hash',
  'domain_hash',
  'value_hash',
  'relationship_health_hash',
  'review_token_hash',
  'intake_payload_hash',
  'plan_reference',
  // Secret-bearing configuration / webhook / workflow / operational columns
  'custom_headers',
  'strategy_config',
  'target_url',
  'response_headers',
  'response_body',
  'config_json',
  'value_json',
  'evidence_json',
  'success_actions',
  'failure_actions',
  'webhook_log',
  'gateway_metadata',
  'provider_metadata',
])

export const ALLOWED_SECRET_LIKE_COLUMNS: Readonly<Record<string, string>> = {
  input_tokens: 'LLM usage counter.',
  output_tokens: 'LLM usage counter.',
  cached_input_tokens: 'LLM usage counter.',
  reasoning_tokens: 'LLM usage counter.',
  loop_max_tokens: 'LLM loop budget setting.',
  token_budget: 'LLM budget setting.',
  tokens_used: 'LLM usage counter.',
  llm_tokens_used: 'LLM usage counter.',
  token_estimate: 'Document size estimate.',
  agent_definition_hash: 'Content fingerprint, not a secret.',
  definition_hash: 'Agent definition content fingerprint, not a secret.',
  system_prompt_hash: 'Content fingerprint, not a secret.',
  integrity_hash: 'Consent integrity fingerprint, not a secret.',
  configuration_hash: 'Content fingerprint, not a secret.',
  assortment_scope_hash: 'Content fingerprint, not a secret.',
  schema_hash: 'Content fingerprint, not a secret.',
  content_hash: 'Content fingerprint, not a secret.',
  document_content_hash: 'Legal document content fingerprint, not a secret.',
  terms_document_content_hash: 'Legal document content fingerprint, not a secret.',
  request_hash: 'Idempotency fingerprint, not a secret.',
  manifest_hash: 'Eval-set content fingerprint, not a secret.',
  credential_mode: 'Enum describing how credentials are supplied.',
  credentials_ref: 'Reference id of a credential record, not the credential.',
  previous_secret_set_at: 'Timestamp only.',
  push_token_updated_at: 'Timestamp only.',
}

export function isTableDenied(tableName: string): boolean {
  return Object.prototype.hasOwnProperty.call(DENIED_TABLES, tableName)
}

export function isColumnDenied(column: string, extraDenied: ReadonlySet<string> = new Set()): boolean {
  if (DENIED_COLUMNS.has(column) || extraDenied.has(column)) return true
  return SECRET_COLUMN_PATTERN.test(column) && !Object.prototype.hasOwnProperty.call(ALLOWED_SECRET_LIKE_COLUMNS, column)
}

export function isSecretLikeColumnAccountedFor(column: string): boolean {
  if (!SECRET_COLUMN_PATTERN.test(column)) return true
  return DENIED_COLUMNS.has(column) || Object.prototype.hasOwnProperty.call(ALLOWED_SECRET_LIKE_COLUMNS, column)
}

export function partitionColumns(
  columns: readonly string[],
  extraDenied: ReadonlySet<string> = new Set(),
): { exported: string[]; omitted: string[] } {
  const exported: string[] = []
  const omitted: string[] = []
  for (const column of columns) {
    if (isColumnDenied(column, extraDenied)) omitted.push(column)
    else exported.push(column)
  }
  return { exported, omitted }
}
