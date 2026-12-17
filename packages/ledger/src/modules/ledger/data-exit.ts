import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Reviewed safe scalar leaf paths inside `journal_entry_lines.contractor_snapshot`,
 * matching the explicit counterparty snapshot contract in
 * `.ai/specs/2026-08-18-general-ledger-core-engine.md` (`vendor_invoice` and
 * `payment` variants: masked bank account only, never full account numbers).
 *
 * Explicitly omits any arbitrary or unreviewed keys injected into the
 * `contractor_snapshot` JSON payload.
 */
const LEDGER_CONTRACTOR_SNAPSHOT_ALLOWED_PATHS = [
  'source',
  'contractorId',
  'name',
  'taxId',
  'bankAccountMasked',
  'whitelistCheck.status',
  'whitelistCheck.checkedAt',
  'whitelistCheck.requestId',
] as const

/**
 * Data Exit declaration for the Core `ledger` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies,
 * exclusions, denyFields, or tenant-shared opt-in).
 *
 * Table classification (all 9 owned tables):
 * - Accounting configuration & chart of accounts: `fiscal_periods`,
 *   `ledger_account_groups`, `ledger_account_types`, `ledger_accounts`,
 *   `ledger_scope_states`.
 * - Statutory append-only general-ledger journal & numbering:
 *   `journal_entries`, `journal_entry_lines`, `journal_entry_sequences`.
 * - Operational idempotency deduplication: `ledger_idempotency_receipts`.
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted across all 9 entities as the scope root.
 * - `ledger:ledger_idempotency_receipt.{key_hash,request_digest,response_body}`:
 *   internal request hashes/digests and opaque cached HTTP response payload.
 * - `ledger:journal_entry_line.contractor_snapshot.*` outside
 *   `LEDGER_CONTRACTOR_SNAPSHOT_ALLOWED_PATHS`: any unreviewed keys (e.g. raw
 *   unmasked bank account details or arbitrary metadata) are omitted.
 *
 * Encryption, scoping & external-file notes:
 * - `ledger:journal_entry_line.contractor_snapshot` is encrypted at rest via
 *   `ledger/encryption.ts`. In `plain` mode, the Data Exit exporter decrypts
 *   the column and parses its JSON object before applying
 *   `allowNestedPaths` leaf projection.
 * - All 7 tables carry non-null `tenant_id` and non-null `organization_id` for
 *   strict tenant and organization isolation (`includeTenantSharedRowsInOrgScope`
 *   remains unset).
 * - `ledger` owns no out-of-database storage files or attachments.
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'ledger:fiscal_period': {
        allowFields: [
          'id',
          'organization_id',
          'start_date',
          'end_date',
          'is_locked',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'ledger:ledger_account_group': {
        allowFields: [
          'id',
          'organization_id',
          'jurisdiction',
          'code',
          'name',
          'created_at',
        ],
      },
      'ledger:ledger_account_type': {
        allowFields: [
          'id',
          'organization_id',
          'number',
          'name',
          'normal_balance',
          'account_group_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'ledger:ledger_account': {
        allowFields: [
          'id',
          'organization_id',
          'number',
          'account_type_id',
          'currency_id',
          'description',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'ledger:journal_entry': {
        allowFields: [
          'id',
          'organization_id',
          'sequence_number',
          'posted_at',
          'operation_date',
          'document_type',
          'document_number',
          'document_date',
          'posted_by',
          'description',
          'type',
          'currency_id',
          'exchange_rate',
          'reference_type',
          'reference_id',
        ],
      },
      'ledger:journal_entry_line': {
        allowFields: [
          'id',
          'organization_id',
          'journal_entry_id',
          'account_id',
          'debit',
          'credit',
          'currency_id',
          'exchange_rate',
          'amount_currency',
        ],
        allowNestedPaths: {
          contractor_snapshot: [...LEDGER_CONTRACTOR_SNAPSHOT_ALLOWED_PATHS],
        },
      },
      'ledger:journal_entry_sequence': {
        allowFields: [
          'id',
          'organization_id',
          'next_value',
          'created_at',
        ],
      },
      'ledger:ledger_scope_state': {
        allowFields: [
          'id',
          'organization_id',
          'idempotency_epoch',
          'report_revision',
          'idempotency_key_required',
          'key_required_since',
          'posting_base_currency_id',
          'base_currency_attested_at',
          'created_at',
          'updated_at',
        ],
      },
      'ledger:ledger_idempotency_receipt': {
        allowFields: [
          'id',
          'organization_id',
          'actor_id',
          'operation',
          'key_epoch',
          'key_issue_date',
          'status',
          'attempt_id',
          'attempt_started_at',
          'response_status',
          'outcome_ref',
          'reserved_at',
          'completed_at',
          'response_purged_at',
        ],
      },
    },
  },
}

export default dataExit
