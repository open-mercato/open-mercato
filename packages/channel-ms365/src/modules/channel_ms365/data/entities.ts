import { OptionalProps } from '@mikro-orm/core'
import { Entity, Index, PrimaryKey, Property, Unique } from '@mikro-orm/decorators/legacy'

export type Ms365ContactImportStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'

export type Ms365ContactImportLinkState = 'pending' | 'done'

export type Ms365ContactImportResultEntry = {
  index: number
  contactId?: string
  outcome: string
  personEntityId?: string
  companyEntityId?: string
  companyOutcome?: string
  code?: string
  notes?: string[]
}

@Entity({ tableName: 'channel_ms365_contact_imports' })
@Index({
  name: 'channel_ms365_contact_imports_user_idx',
  expression:
    `create index "channel_ms365_contact_imports_user_idx" on "channel_ms365_contact_imports" ("tenant_id", "organization_id", "user_id", "created_at" desc)`,
})
@Index({
  name: 'channel_ms365_contact_imports_retention_idx',
  properties: ['tenantId', 'organizationId', 'status', 'updatedAt'],
})
@Index({
  name: 'channel_ms365_contact_imports_active_uq',
  expression:
    `create unique index "channel_ms365_contact_imports_active_uq" on "channel_ms365_contact_imports" ("tenant_id", "organization_id", "user_id") where status in ('queued', 'running')`,
})
@Index({
  name: 'channel_ms365_contact_imports_results_gin',
  expression:
    `create index "channel_ms365_contact_imports_results_gin" on "channel_ms365_contact_imports" using gin ("result_items" jsonb_path_ops)`,
})
export class Ms365ContactImport {
  [OptionalProps]?:
    | 'progressJobId'
    | 'status'
    | 'attemptId'
    | 'cancelRequestedAt'
    | 'requestItems'
    | 'resultItems'
    | 'createdCount'
    | 'skippedCount'
    | 'failedCount'
    | 'errorCode'
    | 'createdAt'
    | 'updatedAt'
    | 'completedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'user_id', type: 'uuid' })
  userId!: string

  @Property({ name: 'channel_id', type: 'uuid' })
  channelId!: string

  @Property({ name: 'progress_job_id', type: 'uuid', nullable: true })
  progressJobId?: string | null

  @Property({ name: 'status', type: 'text', default: 'queued' })
  status: Ms365ContactImportStatus = 'queued'

  @Property({ name: 'attempt_id', type: 'uuid', nullable: true })
  attemptId?: string | null

  @Property({ name: 'cancel_requested_at', type: Date, nullable: true })
  cancelRequestedAt?: Date | null

  @Property({ name: 'item_count', type: 'int' })
  itemCount!: number

  @Property({ name: 'request_items', type: 'json', nullable: true })
  requestItems?: unknown

  @Property({ name: 'result_items', type: 'json', nullable: true })
  resultItems?: Ms365ContactImportResultEntry[] | null

  @Property({ name: 'created_count', type: 'int', default: 0 })
  createdCount: number = 0

  @Property({ name: 'skipped_count', type: 'int', default: 0 })
  skippedCount: number = 0

  @Property({ name: 'failed_count', type: 'int', default: 0 })
  failedCount: number = 0

  @Property({ name: 'error_code', type: 'text', nullable: true })
  errorCode?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'completed_at', type: Date, nullable: true })
  completedAt?: Date | null
}

@Entity({ tableName: 'channel_ms365_contact_import_links' })
@Unique({
  name: 'channel_ms365_contact_import_links_contact_uq',
  properties: ['tenantId', 'organizationId', 'userId', 'graphContactId'],
})
@Index({
  name: 'channel_ms365_contact_import_links_person_idx',
  properties: ['tenantId', 'organizationId', 'personEntityId'],
})
@Index({
  name: 'channel_ms365_contact_import_links_pending_idx',
  expression:
    `create index "channel_ms365_contact_import_links_pending_idx" on "channel_ms365_contact_import_links" ("tenant_id", "organization_id", "updated_at") where state = 'pending'`,
})
export class Ms365ContactImportLink {
  [OptionalProps]?: 'state' | 'personEntityId' | 'companyEntityId' | 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'user_id', type: 'uuid' })
  userId!: string

  @Property({ name: 'graph_contact_id', type: 'text' })
  graphContactId!: string

  @Property({ name: 'state', type: 'text', default: 'pending' })
  state: Ms365ContactImportLinkState = 'pending'

  @Property({ name: 'person_entity_id', type: 'uuid', nullable: true })
  personEntityId?: string | null

  @Property({ name: 'company_entity_id', type: 'uuid', nullable: true })
  companyEntityId?: string | null

  @Property({ name: 'import_id', type: 'uuid' })
  importId!: string

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}
