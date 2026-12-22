import { Entity, PrimaryKey, Property, Index, Unique, Check } from '@mikro-orm/decorators/legacy'

@Entity({ tableName: 'reports_folders' })
@Index({ name: 'reports_folders_scope_idx', properties: ['tenantId', 'organizationId', 'parentFolderId'] })
@Index({ name: 'reports_folders_owner_idx', properties: ['ownerUserId'] })
@Check({ name: 'reports_folders_kind_owner_chk', expression: `("kind" = 'public' AND "owner_user_id" IS NULL) OR ("kind" = 'private' AND "owner_user_id" IS NOT NULL)` })
export class ReportFolder {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'parent_folder_id', type: 'uuid', nullable: true })
  parentFolderId?: string | null

  @Property({ name: 'owner_user_id', type: 'uuid', nullable: true })
  ownerUserId?: string | null

  @Property({ type: 'text' })
  kind!: 'private' | 'public'

  @Property({ type: 'text' })
  name!: string

  @Property({ name: 'position', type: 'int', default: 0 })
  position: number = 0

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date(), nullable: true })
  updatedAt?: Date | null

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

@Entity({ tableName: 'reports_folder_shares' })
@Index({ name: 'reports_folder_shares_scope_idx', properties: ['tenantId', 'organizationId'] })
@Index({ name: 'reports_folder_shares_folder_idx', properties: ['folderId'] })
@Unique({ name: 'reports_folder_shares_uniq', properties: ['folderId', 'principalType', 'principalId'] })
export class ReportFolderShare {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'folder_id', type: 'uuid' })
  folderId!: string

  @Property({ name: 'principal_type', type: 'text' })
  principalType!: 'user' | 'role'

  @Property({ name: 'principal_id', type: 'uuid' })
  principalId!: string

  @Property({ type: 'text' })
  permission!: 'view' | 'edit'

  @Property({ name: 'granted_by_user_id', type: 'uuid' })
  grantedByUserId!: string

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date(), nullable: true })
  updatedAt?: Date | null
}

@Entity({ tableName: 'reports_dashboards' })
@Index({ name: 'reports_dashboards_scope_idx', properties: ['tenantId', 'organizationId'] })
@Index({ name: 'reports_dashboards_folder_idx', properties: ['folderId'] })
@Index({ name: 'reports_dashboards_owner_idx', properties: ['ownerUserId'] })
@Unique({
  name: 'reports_dashboards_folder_name_uniq',
  expression:
    'create unique index "reports_dashboards_folder_name_uniq" on "reports_dashboards" ("tenant_id","organization_id","folder_id","name") where "deleted_at" is null',
})
export class ReportDashboard {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'folder_id', type: 'uuid' })
  folderId!: string

  @Property({ name: 'owner_user_id', type: 'uuid' })
  ownerUserId!: string

  @Property({ type: 'text' })
  name!: string

  @Property({ type: 'text', nullable: true })
  description?: string | null

  @Property({ name: 'layout_json', type: 'json' })
  layoutJson!: unknown

  @Property({ name: 'parameters_json', type: 'json' })
  parametersJson: unknown = []

  /** Dashboard filters and per-tile field mappings (`{ filters, mappings }`). */
  @Property({ name: 'filters_json', type: 'json', nullable: true })
  filtersJson?: unknown = null

  /** `viewer` (default) or `specified_user` (decision D6). */
  @Property({ name: 'run_as_mode', type: 'text', default: 'viewer' })
  runAsMode: 'viewer' | 'specified_user' = 'viewer'

  @Property({ name: 'run_as_user_id', type: 'uuid', nullable: true })
  runAsUserId?: string | null

  @Property({ name: 'allow_view_as', type: 'boolean', default: false })
  allowViewAs: boolean = false

  @Property({ name: 'refresh_interval_minutes', type: 'int', nullable: true })
  refreshIntervalMinutes?: number | null

  @Property({ name: 'version', type: 'int', default: 1 })
  version: number = 1

  @Property({ name: 'last_executed_at', type: Date, nullable: true })
  lastExecutedAt?: Date | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date(), nullable: true })
  updatedAt?: Date | null

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

@Entity({ tableName: 'reports_embeds' })
@Index({
  name: 'reports_embeds_spot_idx',
  expression:
    'create index "reports_embeds_spot_idx" on "reports_embeds" ("tenant_id","host_spot_id","host_entity_id") where "deleted_at" is null and "enabled" = true',
})
@Index({
  name: 'reports_embeds_scope_spot_idx',
  expression:
    'create index "reports_embeds_scope_spot_idx" on "reports_embeds" ("tenant_id","organization_id","host_spot_id") where "deleted_at" is null',
})
export class ReportEmbed {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'host_spot_id', type: 'text' })
  hostSpotId!: string

  @Property({ name: 'host_entity_id', type: 'text' })
  hostEntityId!: string

  @Property({ name: 'artifact_type', type: 'text' })
  artifactType!: 'report' | 'dashboard'

  @Property({ name: 'artifact_id', type: 'uuid' })
  artifactId!: string

  @Property({ name: 'param_bindings_json', type: 'json' })
  paramBindingsJson: unknown = {}

  @Property({ name: 'display_title', type: 'text', nullable: true })
  displayTitle?: string | null

  @Property({ name: 'position', type: 'int', default: 0 })
  position: number = 0

  /** Always `bottom`: the record page's "Analytics" section (reports review feedback round 2, D-8). */
  @Property({ name: 'placement', type: 'text', default: 'bottom' })
  placement: 'bottom' = 'bottom'

  /** `compact` | `normal` | `tall`. */
  @Property({ name: 'size', type: 'text', default: 'normal' })
  size: 'compact' | 'normal' | 'tall' = 'normal'

  /** Collapsed cards do not run until expanded. */
  @Property({ name: 'collapsed', type: 'boolean', default: false })
  collapsed: boolean = false

  /** `{ requiredFeatures?: string[]; condition?: EmbedCondition }` (spec §3). */
  @Property({ name: 'visibility_json', type: 'json', nullable: true })
  visibilityJson?: unknown | null

  @Property({ name: 'enabled', type: 'boolean', default: true })
  enabled: boolean = true

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date(), nullable: true })
  updatedAt?: Date | null

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

@Entity({ tableName: 'reports_schedules' })
@Index({ name: 'reports_schedules_scope_idx', properties: ['tenantId', 'organizationId'] })
@Index({ name: 'reports_schedules_report_idx', properties: ['reportId'] })
@Index({
  name: 'reports_schedules_next_run_idx',
  expression:
    'create index "reports_schedules_next_run_idx" on "reports_schedules" ("next_run_at","enabled") where "deleted_at" is null',
})
export class ReportSchedule {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  /** Principal the schedule executes as (live ACL at run time). Null on rows created before 2026-11-23 → report owner. */
  @Property({ name: 'owner_user_id', type: 'uuid', nullable: true })
  ownerUserId?: string | null

  @Property({ name: 'report_id', type: 'uuid' })
  reportId!: string

  @Property({ type: 'text' })
  name!: string

  @Property({ type: 'text' })
  cadence!: string

  @Property({ type: 'text' })
  timezone!: string

  @Property({ name: 'recipients_json', type: 'json' })
  recipientsJson: unknown = []

  @Property({ name: 'params_json', type: 'json' })
  paramsJson: unknown = {}

  @Property({ name: 'formats_json', type: 'json' })
  formatsJson: unknown = ['csv']

  /** `recipient`: run once per recipient with their own live ACL; `owner`: run once as the owner (reports.admin only). */
  @Property({ name: 'run_as', type: 'text', default: 'recipient' })
  runAs: 'recipient' | 'owner' = 'recipient'

  /** Grouped reports: deliver the files with each group's Details rows. */
  @Property({ name: 'export_details', type: 'boolean', default: false })
  exportDetails: boolean = false

  @Property({ type: 'boolean', default: true })
  enabled: boolean = true

  @Property({ name: 'last_run_at', type: Date, nullable: true })
  lastRunAt?: Date | null

  @Property({ name: 'next_run_at', type: Date, nullable: true })
  nextRunAt?: Date | null

  @Property({ name: 'failure_count', type: 'int', default: 0 })
  failureCount: number = 0

  /** Conditional alert (spec 8): send only when the condition on a measure holds. Null = always send. */
  @Property({ name: 'condition_json', type: 'json', nullable: true })
  conditionJson?: unknown | null

  /** Alert state per run identity (last observed values, whether the condition held) for `changed_by_pct` and notify-once. */
  @Property({ name: 'last_condition_value', type: 'json', nullable: true })
  lastConditionValue?: unknown | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date(), nullable: true })
  updatedAt?: Date | null

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

/**
 * Reporting snapshot (spec 8): captures an aggregated report's result on a
 * cadence into `reports_snapshot_rows`, exposed as the synthetic dataset
 * `reports.snapshot_<id>` for trend reports over history.
 */
@Entity({ tableName: 'reports_snapshots' })
@Index({ name: 'reports_snapshots_scope_idx', properties: ['tenantId', 'organizationId'] })
@Index({ name: 'reports_snapshots_report_idx', properties: ['reportId'] })
@Index({
  name: 'reports_snapshots_next_run_idx',
  expression:
    'create index "reports_snapshots_next_run_idx" on "reports_snapshots" ("next_run_at") where "enabled" = true and "deleted_at" is null',
})
export class ReportSnapshot {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'report_id', type: 'uuid' })
  reportId!: string

  /** Principal the capture runs as (live ACL at capture time). */
  @Property({ name: 'owner_user_id', type: 'uuid' })
  ownerUserId!: string

  @Property({ type: 'text' })
  name!: string

  /** Schedule cadence string (`daily@09:00`, `weekly:mon@09:00`, `monthly:1@09:00`, `cron:…`). */
  @Property({ type: 'text' })
  cadence!: string

  @Property({ type: 'text' })
  timezone!: string

  @Property({ name: 'params_json', type: 'json' })
  paramsJson: unknown = {}

  @Property({ name: 'retention_days', type: 'int', default: 730 })
  retentionDays: number = 730

  @Property({ type: 'boolean', default: true })
  enabled: boolean = true

  @Property({ name: 'next_run_at', type: Date, nullable: true })
  nextRunAt?: Date | null

  @Property({ name: 'last_run_at', type: Date, nullable: true })
  lastRunAt?: Date | null

  @Property({ name: 'last_row_count', type: 'int', nullable: true })
  lastRowCount?: number | null

  @Property({ name: 'last_error', type: 'text', nullable: true })
  lastError?: string | null

  @Property({ name: 'failure_count', type: 'int', default: 0 })
  failureCount: number = 0

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date(), nullable: true })
  updatedAt?: Date | null

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

/** One captured group row of a snapshot (append-only; pruned by retention). */
@Entity({ tableName: 'reports_snapshot_rows' })
@Index({ name: 'reports_snapshot_rows_scope_idx', properties: ['tenantId', 'organizationId', 'snapshotId', 'snapshotAt'] })
export class ReportSnapshotRow {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'snapshot_id', type: 'uuid' })
  snapshotId!: string

  @Property({ name: 'snapshot_at', type: Date })
  snapshotAt!: Date

  /** Group keys + measure values of one result row (encrypted at rest). */
  @Property({ name: 'row_json', type: 'json' })
  rowJson: unknown = {}

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()
}

@Entity({ tableName: 'reports_reports' })
@Index({ name: 'reports_reports_scope_idx', properties: ['tenantId', 'organizationId'] })
@Index({ name: 'reports_reports_folder_idx', properties: ['folderId'] })
@Index({ name: 'reports_reports_owner_idx', properties: ['ownerUserId'] })
@Index({ name: 'reports_reports_dataset_idx', properties: ['datasetId'] })
@Unique({
  name: 'reports_reports_folder_name_uniq',
  expression:
    'create unique index "reports_reports_folder_name_uniq" on "reports_reports" ("tenant_id","organization_id","folder_id","name") where "deleted_at" is null',
})
export class Report {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'folder_id', type: 'uuid' })
  folderId!: string

  @Property({ name: 'owner_user_id', type: 'uuid' })
  ownerUserId!: string

  @Property({ type: 'text' })
  name!: string

  @Property({ type: 'text', nullable: true })
  description?: string | null

  @Property({ type: 'text' })
  type!: 'flat_list' | 'grouped' | 'pivot' | 'chart' | 'summary'

  @Property({ name: 'dataset_id', type: 'text' })
  datasetId!: string

  @Property({ name: 'definition_json', type: 'json' })
  definitionJson!: unknown

  @Property({ name: 'parameters_json', type: 'json' })
  parametersJson: unknown = []

  @Property({ name: 'version', type: 'int', default: 1 })
  version: number = 1

  @Property({ name: 'last_executed_at', type: Date, nullable: true })
  lastExecutedAt?: Date | null

  /** Materialisation policy (`refreshPolicy`, `intervalMinutes`, `parameterSets`); null = not materialised. */
  @Property({ name: 'materialization_json', type: 'json', nullable: true })
  materializationJson?: Record<string, unknown> | null

  /** Result cache TTL override in seconds (60 – 86 400); null = default 5 min. */
  @Property({ name: 'cache_ttl_seconds', type: 'int', nullable: true })
  cacheTtlSeconds?: number | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date(), nullable: true })
  updatedAt?: Date | null

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

@Entity({ tableName: 'reports_executions' })
@Index({ name: 'reports_executions_report_idx', properties: ['reportId'] })
@Index({ name: 'reports_executions_schedule_idx', properties: ['scheduleId'] })
@Index({ name: 'reports_executions_tenant_status_idx', properties: ['tenantId', 'status'] })
@Index({ name: 'reports_executions_started_at_idx', properties: ['startedAt'] })
@Index({ name: 'reports_executions_requester_idx', properties: ['tenantId', 'organizationId', 'requestedByUserId', 'createdAt'] })
@Index({ name: 'reports_executions_dedupe_idx', properties: ['tenantId', 'organizationId', 'reportId', 'paramsHash', 'status'] })
@Index({
  name: 'reports_executions_attachment_idx',
  expression:
    'create index "reports_executions_attachment_idx" on "reports_executions" ("result_attachment_id") where "result_attachment_id" is not null',
})
export class ReportExecution {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  /** Report this execution ran; null for dashboard exports (`dashboard_id` set instead). */
  @Property({ name: 'report_id', type: 'uuid', nullable: true })
  reportId?: string | null

  /** Dashboard of a dashboard PDF export. */
  @Property({ name: 'dashboard_id', type: 'uuid', nullable: true })
  dashboardId?: string | null

  /** Export file format (`csv` / `xlsx` / `json` / `pdf`) when the execution produced a file. */
  @Property({ type: 'text', nullable: true })
  format?: string | null

  @Property({ name: 'schedule_id', type: 'uuid', nullable: true })
  scheduleId?: string | null

  @Property({ name: 'requested_by_user_id', type: 'uuid', nullable: true })
  requestedByUserId?: string | null

  @Property({ name: 'params_hash', type: 'text' })
  paramsHash!: string

  /** `skipped`: a conditional-alert schedule ran but its condition did not hold (spec 8). */
  @Property({ type: 'text' })
  status!: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'skipped'

  /** Execution tier (`async` for background runs; null on rows written before tiers). */
  @Property({ type: 'text', nullable: true })
  tier?: 'interactive' | 'run' | 'async' | null

  @Property({ name: 'progress_job_id', type: 'uuid', nullable: true })
  progressJobId?: string | null

  /** Export file stored in the attachments module (private partition, owner `reports:execution`). */
  @Property({ name: 'result_attachment_id', type: 'uuid', nullable: true })
  resultAttachmentId?: string | null

  @Property({ name: 'cancel_requested_at', type: Date, nullable: true })
  cancelRequestedAt?: Date | null

  /** When the stored result was computed. */
  @Property({ name: 'as_of', type: Date, nullable: true })
  asOf?: Date | null

  /** Visibility fingerprint of the requester at dispatch (deduplication key). */
  @Property({ name: 'visibility_fingerprint', type: 'text', nullable: true })
  visibilityFingerprint?: string | null

  @Property({ name: 'started_at', type: Date })
  startedAt!: Date

  @Property({ name: 'completed_at', type: Date, nullable: true })
  completedAt?: Date | null

  @Property({ name: 'row_count', type: 'int', nullable: true })
  rowCount?: number | null

  @Property({ name: 'duration_ms', type: 'int', nullable: true })
  durationMs?: number | null

  @Property({ name: 'error_text', type: 'text', nullable: true })
  errorText?: string | null

  @Property({ name: 'result_blob_id', type: 'uuid', nullable: true })
  resultBlobId?: string | null

  /** Async run result rows (bounded by `OM_REPORTS_ASYNC_CAP`), served by the execution download route. */
  @Property({ name: 'result_json', type: 'json', nullable: true })
  resultJson?: Record<string, unknown>[] | null

  /** Execution meta (column descriptors, truncation, definition snapshot) for the stored result. */
  @Property({ name: 'result_meta_json', type: 'json', nullable: true })
  resultMetaJson?: Record<string, unknown> | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()
}

@Entity({ tableName: 'reports_materializations' })
@Index({ name: 'reports_materializations_scope_idx', properties: ['tenantId', 'organizationId', 'reportId'] })
export class ReportMaterialization {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'report_id', type: 'uuid' })
  reportId!: string

  /** Reserved for tile-level materialisation (dashboards v2, spec 5). */
  @Property({ name: 'dashboard_tile_id', type: 'text', nullable: true })
  dashboardTileId?: string | null

  @Property({ name: 'params_hash', type: 'text' })
  paramsHash!: string

  @Property({ name: 'params_json', type: 'json' })
  paramsJson!: Record<string, unknown>

  @Property({ name: 'visibility_fingerprint', type: 'text' })
  visibilityFingerprint!: string

  /** User whose live ACL computes the result (the author who configured it, or a dashboard's run-as user). */
  @Property({ name: 'run_as_user_id', type: 'uuid', nullable: true })
  runAsUserId?: string | null

  @Property({ name: 'refresh_policy', type: 'text' })
  refreshPolicy!: 'interval' | 'on_change'

  @Property({ name: 'interval_minutes', type: 'int', nullable: true })
  intervalMinutes?: number | null

  @Property({ type: 'text' })
  status!: 'fresh' | 'stale' | 'refreshing' | 'failed'

  /** Stored result (`{ rows, total, meta }`), encrypted like execution results. */
  @Property({ name: 'result_json', type: 'json', nullable: true })
  resultJson?: Record<string, unknown> | null

  @Property({ name: 'row_count', type: 'int', nullable: true })
  rowCount?: number | null

  @Property({ name: 'as_of', type: Date, nullable: true })
  asOf?: Date | null

  @Property({ name: 'next_refresh_at', type: Date })
  nextRefreshAt!: Date

  @Property({ name: 'last_error', type: 'text', nullable: true })
  lastError?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date(), nullable: true })
  updatedAt?: Date | null

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}
