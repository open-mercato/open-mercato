import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Reviewed UUID-array leaf paths inside `customer_group_terms.assortment_scope`.
 *
 * Matches the strict write-side schema `assortmentScopeSchema` in
 * `data/validators.ts`. Any unreviewed keys or recursive `allOf` branches are
 * fail-closed omitted by the GDPR return row projector.
 */
const CUSTOMER_GROUP_ASSORTMENT_SCOPE_ALLOWED_PATHS = [
  'categoryIds',
  'tagIds',
  'excludeProductIds',
  'excludeCategoryIds',
  'excludeTagIds',
] as const

/**
 * Data Exit declaration for the `@open-mercato/customer-groups` (`customer_groups`) module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies,
 * exclusions, denyFields, or tenant-shared opt-in).
 *
 * Scoping notes:
 * - `customer_credit_accounts`, `customer_credit_ledger_entries`, `customer_purchase_approvals` and
 *   `customer_purchase_approval_email_deliveries` carry non-null `tenant_id` and non-null
 *   `organization_id` for strict tenant+organization isolation.
 * - `customer_groups`, `customer_group_memberships`, and `customer_group_terms`
 *   carry non-null `tenant_id` and nullable `organization_id` (groups and terms
 *   are tenant-scoped by design, mirroring `catalog_price_kinds`). Leaving
 *   `includeTenantSharedRowsInOrgScope` unset preserves standard Data Exit
 *   isolation: tenant-scoped runs export all tenant rows cleanly, while
 *   organization-scoped runs strictly match `organization_id = :org` and report
 *   `organization_id IS NULL` rows in `excludedTenantShared`.
 *
 * Encryption notes:
 * - `customer_credit_accounts.hold_reason` and
 *   `customer_credit_ledger_entries.note` are declared in `encryption.ts` and
 *   decrypted by Data Exit before GDPR return projection in plain mode.
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted across all entities as the scope root.
 * - `customer_groups.metadata` and `customer_group_terms.metadata`: arbitrary
 *   opaque `Record<string, unknown>` JSONB bags with no fixed reviewed schema.
 * - Purchase approval actor IDs and encrypted decision notes are omitted, and so is the
 *   e-mail delivery `recipient_key` (a portal user id).
 * - Unreviewed keys and recursive `allOf` entries inside
 *   `customer_group_terms.assortment_scope`.
 *
 * Undo snapshots belong to the audit log; its Data Exit adapter owns their export classification.
 *
 * External files audit:
 * - `customer_groups` owns no out-of-database files, attachments, or external
 *   object sources.
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'customer_groups:customer_group': {
        allowFields: [
          'id',
          'organization_id',
          'code',
          'name',
          'description',
          'kind',
          'parent_id',
          'priority',
          'is_default',
          'is_active',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'customer_groups:customer_group_membership': {
        allowFields: [
          'id',
          'organization_id',
          'group_id',
          'customer_id',
          'source',
          'valid_from',
          'valid_until',
          'assigned_by_user_id',
          'notes',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'customer_groups:customer_group_terms': {
        allowFields: [
          'id',
          'organization_id',
          'group_id',
          'price_kind_id',
          'payment_terms_days',
          'allow_purchase_on_account',
          'default_credit_limit',
          'credit_currency_code',
          'approval_required_above',
          'min_order_value',
          'terms_currency_code',
          'approval_policy',
          'allow_quote_requests',
          'requires_po_number',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          assortment_scope: [...CUSTOMER_GROUP_ASSORTMENT_SCOPE_ALLOWED_PATHS],
        },
      },
      'customer_groups:customer_credit_account': {
        allowFields: [
          'id',
          'organization_id',
          'customer_id',
          'currency_code',
          'credit_limit_amount',
          'credit_limit_currency_code',
          'credit_limit_currency_decimal_places',
          'is_on_hold',
          'hold_reason',
          'updated_by_user_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'customer_groups:customer_purchase_approval': {
        allowFields: [
          'id',
          'organization_id',
          'customer_id',
          'subject_type',
          'subject_id',
          'amount_gross_amount',
          'amount_gross_currency_code',
          'amount_gross_currency_decimal_places',
          'approval_policy',
          'status',
          'buyer_decision',
          'buyer_decided_at',
          'merchant_decision',
          'merchant_decided_at',
          'decided_at',
          'withdrawn_reason',
          'expires_at',
          'created_at',
          'updated_at',
        ],
      },
      'customer_groups:customer_purchase_approval_email_delivery': {
        allowFields: [
          'id',
          'organization_id',
          'approval_id',
          'kind',
          'created_at',
        ],
      },
      'customer_groups:customer_credit_ledger_entry': {
        allowFields: [
          'id',
          'organization_id',
          'credit_account_id',
          'entry_type',
          'amount_amount',
          'amount_currency_code',
          'amount_currency_decimal_places',
          'source_type',
          'source_id',
          'related_entry_id',
          'linked_order_id',
          'idempotency_key',
          'balance_after_amount',
          'balance_after_currency_code',
          'balance_after_currency_decimal_places',
          'created_by_actor_type',
          'created_by_user_id',
          'note',
          'created_at',
        ],
      },
    },
  },
}

export default dataExit
