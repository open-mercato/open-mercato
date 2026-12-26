import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Reviewed safe leaf paths inside `staff_time_projects.customer_snapshot` and
 * `staff_time_reports.customer_snapshot`.
 *
 * Matches the write-side denormalization in `resolveCustomerSnapshot` /
 * `buildCustomerSnapshot` (`name`, `kind`, `email`, `taxId`) and read-side
 * customer name fallbacks (`displayName`, `display_name`, `legalName`,
 * `legal_name`, `companyName`, `label`). Any other arbitrary keys are omitted.
 */
const STAFF_PROJECT_CUSTOMER_SNAPSHOT_PATHS = [
  'name',
  'displayName',
  'display_name',
  'legalName',
  'legal_name',
  'companyName',
  'label',
  'kind',
  'email',
  'taxId',
]

/**
 * Reviewed safe leaf paths inside `staff_support_tickets.customer_snapshot`.
 *
 * Matches `commands/support-tickets.ts` (`displayName`, `kind`,
 * `reporterDisplayName`) plus customer name/email compatibility keys.
 */
const STAFF_SUPPORT_TICKET_CUSTOMER_SNAPSHOT_PATHS = [
  'displayName',
  'name',
  'email',
  'kind',
  'reporterDisplayName',
]

/**
 * Reviewed safe leaf paths inside `staff_support_tickets.category_snapshot`.
 */
const STAFF_SUPPORT_TICKET_CATEGORY_SNAPSHOT_PATHS = [
  'value',
  'label',
]

/**
 * Reviewed safe leaf paths inside `staff_support_tickets.customer_request_snapshot`.
 *
 * Note: this column is encrypted at rest via `staff/encryption.ts`; in plain
 * `gdpr_return` runs, Data Exit decrypts and parses it before leaf projection.
 */
const STAFF_SUPPORT_TICKET_REQUEST_SNAPSHOT_PATHS = [
  'subject',
  'body',
]

/**
 * Reviewed safe leaf paths inside `staff_time_task_comments.author_display_snapshot`.
 */
const STAFF_TASK_COMMENT_AUTHOR_DISPLAY_SNAPSHOT_PATHS = [
  'displayName',
]

/**
 * Reviewed scalar audit leaf paths inside `staff_time_report_events.metadata`
 * across `closed`, `unlocked`, and `exported` events.
 */
const STAFF_TIME_REPORT_EVENT_METADATA_PATHS = [
  'frozenEntryCount',
  'lockedEntryCount',
  'totalAmount',
  'currencyCode',
  'roundingUnitMinutes',
  'roundingDirection',
  'unlockedEntryCount',
  'transferredLockCount',
  'frozenTotalAmount',
  'frozenBillableMinutes',
  'frozenNonbillableMinutes',
  'format',
  'grouping',
  'rowCount',
]

/**
 * Data Exit declaration for the Core `staff` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies,
 * exclusions, denyFields, or tenant-shared opt-in; every staff table carries
 * non-null `tenant_id` and non-null `organization_id` for strict isolation).
 *
 * Explicit GDPR return omissions:
 * - `tenant_id` is omitted across all 25 entities as the scope root.
 * - Unreviewed extra keys inside `customer_snapshot`, `category_snapshot`,
 *   `customer_request_snapshot`, `author_display_snapshot`, and
 *   `staff_time_report_events.metadata` are omitted by leaf allowlists.
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'staff:staff_team': {
        allowFields: [
          'id',
          'organization_id',
          'name',
          'description',
          'is_active',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'staff:staff_team_role': {
        allowFields: [
          'id',
          'organization_id',
          'team_id',
          'name',
          'description',
          'appearance_icon',
          'appearance_color',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'staff:staff_team_member': {
        allowFields: [
          'id',
          'organization_id',
          'team_id',
          'display_name',
          'description',
          'user_id',
          'role_ids',
          'tags',
          'availability_rule_set_id',
          'is_active',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'staff:staff_leave_request': {
        allowFields: [
          'id',
          'organization_id',
          'member_id',
          'start_date',
          'end_date',
          'timezone',
          'status',
          'unavailability_reason_entry_id',
          'unavailability_reason_value',
          'note',
          'decision_comment',
          'submitted_by_user_id',
          'decided_by_user_id',
          'decided_at',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'staff:staff_team_member_comment': {
        allowFields: [
          'id',
          'organization_id',
          'member_id',
          'body',
          'author_user_id',
          'appearance_icon',
          'appearance_color',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'staff:staff_team_member_activity': {
        allowFields: [
          'id',
          'organization_id',
          'member_id',
          'activity_type',
          'subject',
          'body',
          'occurred_at',
          'author_user_id',
          'appearance_icon',
          'appearance_color',
          'created_at',
          'updated_at',
        ],
      },
      'staff:staff_team_member_job_history': {
        allowFields: [
          'id',
          'organization_id',
          'member_id',
          'name',
          'company_name',
          'description',
          'start_date',
          'end_date',
          'created_at',
          'updated_at',
        ],
      },
      'staff:staff_team_member_address': {
        allowFields: [
          'id',
          'organization_id',
          'member_id',
          'name',
          'purpose',
          'company_name',
          'address_line1',
          'address_line2',
          'city',
          'region',
          'postal_code',
          'country',
          'building_number',
          'flat_number',
          'latitude',
          'longitude',
          'is_primary',
          'created_at',
          'updated_at',
        ],
        allowNestedPaths: { coordinates: ['latitude', 'longitude'] },
      },
      'staff:staff_time_entry': {
        allowFields: [
          'id',
          'organization_id',
          'staff_member_id',
          'date',
          'duration_minutes',
          'started_at',
          'ended_at',
          'notes',
          'time_project_id',
          'task_id',
          'customer_id',
          'deal_id',
          'order_id',
          'is_billable',
          'rounded_minutes',
          'rate_override_amount',
          'rate_currency_code',
          'locked_report_id',
          'locked_at',
          'source',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'staff:staff_time_entry_segment': {
        allowFields: [
          'id',
          'organization_id',
          'time_entry_id',
          'started_at',
          'ended_at',
          'segment_type',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'staff:staff_time_project': {
        allowFields: [
          'id',
          'organization_id',
          'name',
          'customer_id',
          'code',
          'description',
          'project_type',
          'color',
          'status',
          'owner_user_id',
          'cost_center',
          'start_date',
          'hourly_rate',
          'currency_code',
          'billable_by_default',
          'budget_kind',
          'budget_value',
          'budget_warn_at_percent',
          'budget_alerted_at_percent',
          'default_assignee_staff_member_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          customer_snapshot: [...STAFF_PROJECT_CUSTOMER_SNAPSHOT_PATHS],
        },
      },
      'staff:staff_time_project_member': {
        allowFields: [
          'id',
          'organization_id',
          'time_project_id',
          'staff_member_id',
          'role',
          'status',
          'show_in_grid',
          'is_assigner',
          'assigned_start_date',
          'assigned_end_date',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'staff:staff_time_task_status': {
        allowFields: [
          'id',
          'organization_id',
          'time_project_id',
          'name',
          'slug',
          'color',
          'position',
          'is_default',
          'is_done',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'staff:staff_time_task': {
        allowFields: [
          'id',
          'organization_id',
          'time_project_id',
          'parent_task_id',
          'task_status_id',
          'sequence_number',
          'reference',
          'title',
          'description',
          'assignee_staff_member_id',
          'position',
          'created_by_user_id',
          'closed_at',
          'source',
          'customer_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'staff:staff_support_ticket': {
        allowFields: [
          'id',
          'organization_id',
          'task_id',
          'reported_by_customer_user_id',
          'support_reference',
          'support_sequence_number',
          'category_value',
          'routed_via',
          'unnotified_at',
          'portal_status_published',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          customer_snapshot: [...STAFF_SUPPORT_TICKET_CUSTOMER_SNAPSHOT_PATHS],
          category_snapshot: [...STAFF_SUPPORT_TICKET_CATEGORY_SNAPSHOT_PATHS],
          customer_request_snapshot: [...STAFF_SUPPORT_TICKET_REQUEST_SNAPSHOT_PATHS],
        },
      },
      'staff:staff_support_routing_rule': {
        allowFields: [
          'id',
          'organization_id',
          'category_value',
          'time_project_id',
          'is_active',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'staff:staff_time_task_comment': {
        allowFields: [
          'id',
          'organization_id',
          'task_id',
          'body',
          'author_user_id',
          'visibility',
          'author_kind',
          'author_customer_user_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          author_display_snapshot: [...STAFF_TASK_COMMENT_AUTHOR_DISPLAY_SNAPSHOT_PATHS],
        },
      },
      'staff:staff_time_tag': {
        allowFields: [
          'id',
          'organization_id',
          'slug',
          'label',
          'color',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'staff:staff_time_task_tag': {
        allowFields: [
          'id',
          'organization_id',
          'tag_id',
          'task_id',
          'created_at',
        ],
      },
      'staff:staff_time_entry_tag': {
        allowFields: [
          'id',
          'organization_id',
          'tag_id',
          'time_entry_id',
          'created_at',
        ],
      },
      'staff:staff_time_report': {
        allowFields: [
          'id',
          'organization_id',
          'customer_id',
          'reference',
          'title',
          'period_kind',
          'period_from',
          'period_to',
          'currency_code',
          'grouping',
          'nonbillable_mode',
          'include_already_reported',
          'show_rates',
          'rounding_unit_minutes',
          'rounding_direction',
          'status',
          'total_billable_minutes',
          'total_nonbillable_minutes',
          'total_amount',
          'closed_at',
          'closed_by_user_id',
          'created_by_user_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          customer_snapshot: [...STAFF_PROJECT_CUSTOMER_SNAPSHOT_PATHS],
        },
      },
      'staff:staff_time_report_project': {
        allowFields: [
          'id',
          'organization_id',
          'report_id',
          'time_project_id',
          'created_at',
        ],
      },
      'staff:staff_time_report_entry': {
        allowFields: [
          'id',
          'organization_id',
          'report_id',
          'time_entry_id',
          'frozen_raw_minutes',
          'frozen_rounded_minutes',
          'frozen_rate_amount',
          'frozen_currency_code',
          'frozen_amount',
          'frozen_is_billable',
          'created_at',
        ],
      },
      'staff:staff_time_report_event': {
        allowFields: [
          'id',
          'organization_id',
          'report_id',
          'event_type',
          'reason',
          'actor_user_id',
          'created_at',
        ],
        allowNestedPaths: {
          metadata: [...STAFF_TIME_REPORT_EVENT_METADATA_PATHS],
        },
      },
      'staff:staff_timesheet_preference': {
        allowFields: [
          'id',
          'organization_id',
          'staff_member_id',
          'last_project_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
    },
  },
}

export default dataExit
