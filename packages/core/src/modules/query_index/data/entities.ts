import { Entity, Index, PrimaryKey, Property, Unique } from '@mikro-orm/decorators/legacy'

// Generic JSONB-backed index rows for any entity ('<module>:<entity>')
@Entity({ tableName: 'entity_indexes' })
@Index({
  name: 'entity_indexes_customer_entity_doc_idx',
  expression:
    `create index "entity_indexes_customer_entity_doc_idx" on "entity_indexes" ("entity_id", "organization_id", "tenant_id") where deleted_at is null and entity_type = 'customers:customer_entity' and organization_id is not null and tenant_id is not null`,
})
@Index({
  name: 'entity_indexes_customer_person_profile_doc_idx',
  expression:
    `create index "entity_indexes_customer_person_profile_doc_idx" on "entity_indexes" ("entity_id", "organization_id", "tenant_id") where deleted_at is null and entity_type = 'customers:customer_person_profile' and organization_id is not null and tenant_id is not null`,
})
@Index({
  name: 'entity_indexes_customer_company_profile_doc_idx',
  expression:
    `create index "entity_indexes_customer_company_profile_doc_idx" on "entity_indexes" ("entity_id", "organization_id", "tenant_id") where deleted_at is null and entity_type = 'customers:customer_company_profile' and organization_id is not null and tenant_id is not null`,
})
@Index({
  name: 'entity_indexes_customer_entity_tenant_doc_idx',
  expression:
    `create index "entity_indexes_customer_entity_tenant_doc_idx" on "entity_indexes" ("tenant_id", "entity_id") where deleted_at is null and entity_type = 'customers:customer_entity' and organization_id is null and tenant_id is not null`,
})
@Index({
  name: 'entity_indexes_customer_person_profile_tenant_doc_idx',
  expression:
    `create index "entity_indexes_customer_person_profile_tenant_doc_idx" on "entity_indexes" ("tenant_id", "entity_id") where deleted_at is null and entity_type = 'customers:customer_person_profile' and organization_id is null and tenant_id is not null`,
})
@Index({
  name: 'entity_indexes_customer_company_profile_tenant_doc_idx',
  expression:
    `create index "entity_indexes_customer_company_profile_tenant_doc_idx" on "entity_indexes" ("tenant_id", "entity_id") where deleted_at is null and entity_type = 'customers:customer_company_profile' and organization_id is null and tenant_id is not null`,
})
@Index({ name: 'entity_indexes_type_tenant_idx', properties: ['entityType', 'tenantId'] })
@Index({
  name: 'entity_indexes_type_tenant_org_active_idx',
  expression:
    'create index "entity_indexes_type_tenant_org_active_idx" on "entity_indexes" ("entity_type", "tenant_id", "organization_id") where "deleted_at" is null',
})
@Unique({
  name: 'entity_indexes_type_entity_org_coalesced_unique',
  properties: ['entityType', 'entityId', 'organizationIdCoalesced'],
})
export class EntityIndexRow {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  // Entity identifier: '<module>:<entity>'
  @Property({ name: 'entity_type', type: 'text' })
  @Index({ name: 'entity_indexes_type_idx' })
  entityType!: string

  // Record id as text for compatibility with uuid/int
  @Property({ name: 'entity_id', type: 'text' })
  @Index({ name: 'entity_indexes_entity_idx' })
  entityId!: string

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  @Index({ name: 'entity_indexes_org_idx' })
  organizationId?: string | null

  @Property({
    name: 'organization_id_coalesced',
    type: 'uuid',
    generated: (cols) => `(coalesce(${cols.organizationId}, '00000000-0000-0000-0000-000000000000'::uuid)) stored`,
    hidden: true,
  })
  organizationIdCoalesced!: string

  @Property({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId?: string | null

  // Flattened document of base fields and custom fields
  @Property({ name: 'doc', type: 'json' })
  doc!: any

  // Optional embedding vector or metadata produced by secondary indexers
  @Property({ name: 'embedding', type: 'json', nullable: true })
  embedding?: any | null

  @Property({ name: 'index_version', type: 'int', default: 1 })
  indexVersion: number = 1

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

// Track long-running index jobs (reindex/purge) per entity and org scope
@Entity({ tableName: 'entity_index_jobs' })
// Coalesced-scope unique index so prepareJob can upsert atomically and two
// concurrent schedulers cannot insert duplicate rows for the same scope (#2739).
// Declared via @Unique with a raw expression (not properties) because the scope
// columns are nullable and NULLs must collapse to one bucket via coalesce; mirrors
// the entity_indexes coalesced uniqueness and the domain_mappings expression unique.
@Unique({
  name: 'entity_index_jobs_scope_unique',
  expression:
    `create unique index "entity_index_jobs_scope_unique" on "entity_index_jobs" ("entity_type", coalesce("organization_id", '00000000-0000-0000-0000-000000000000'::uuid), coalesce("tenant_id", '00000000-0000-0000-0000-000000000000'::uuid), coalesce("partition_index", -1), coalesce("partition_count", -1))`,
})
export class EntityIndexJob {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'entity_type', type: 'text' })
  @Index({ name: 'entity_index_jobs_type_idx' })
  entityType!: string

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  @Index({ name: 'entity_index_jobs_org_idx' })
  organizationId?: string | null

  @Property({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId?: string | null

  @Property({ name: 'partition_index', type: 'int', nullable: true })
  partitionIndex?: number | null

  @Property({ name: 'partition_count', type: 'int', nullable: true })
  partitionCount?: number | null

  @Property({ name: 'processed_count', type: 'int', nullable: true })
  processedCount?: number | null

  @Property({ name: 'total_count', type: 'int', nullable: true })
  totalCount?: number | null

  @Property({ name: 'heartbeat_at', type: Date, nullable: true })
  heartbeatAt?: Date | null

  // 'reindexing' | 'purging'
  @Property({ name: 'status', type: 'text' })
  status!: string

  @Property({ name: 'started_at', type: Date, onCreate: () => new Date() })
  startedAt: Date = new Date()

  @Property({ name: 'finished_at', type: Date, nullable: true })
  finishedAt?: Date | null
}

// Snapshot counts for coverage checks (per entity / tenant / org / withDeleted scope)
@Entity({ tableName: 'entity_index_coverage' })
@Unique({
  name: 'entity_index_coverage_scope_idx',
  properties: ['entityType', 'tenantId', 'organizationId', 'withDeleted'],
})
export class EntityIndexCoverage {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'entity_type', type: 'text' })
  entityType!: string

  @Property({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId?: string | null

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'with_deleted', type: 'boolean', default: false })
  withDeleted: boolean = false

  @Property({ name: 'base_count', type: 'int', unsigned: true, default: 0 })
  baseCount: number = 0

  @Property({ name: 'indexed_count', type: 'int', unsigned: true, default: 0 })
  indexedCount: number = 0

  @Property({ name: 'vector_indexed_count', type: 'int', unsigned: true, default: 0 })
  vectorIndexedCount: number = 0

  @Property({ name: 'refreshed_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  refreshedAt: Date = new Date()
}

@Entity({ tableName: 'indexer_error_logs' })
@Index({ name: 'indexer_error_logs_source_idx', properties: ['source'] })
@Index({ name: 'indexer_error_logs_occurred_idx', properties: ['occurredAt'] })
export class IndexerErrorLog {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'source', type: 'text' })
  source!: string

  @Property({ name: 'handler', type: 'text' })
  handler!: string

  @Property({ name: 'entity_type', type: 'text', nullable: true })
  entityType?: string | null

  @Property({ name: 'record_id', type: 'text', nullable: true })
  recordId?: string | null

  @Property({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId?: string | null

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'payload', type: 'json', nullable: true })
  payload?: any | null

  @Property({ name: 'message', type: 'text' })
  message!: string

  @Property({ name: 'stack', type: 'text', nullable: true })
  stack?: string | null

@Property({ name: 'occurred_at', type: Date, onCreate: () => new Date() })
  occurredAt: Date = new Date()
}

@Entity({ tableName: 'indexer_status_logs' })
@Index({ name: 'indexer_status_logs_source_idx', properties: ['source'] })
@Index({ name: 'indexer_status_logs_occurred_idx', properties: ['occurredAt'] })
export class IndexerStatusLog {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'source', type: 'text' })
  source!: string

  @Property({ name: 'handler', type: 'text' })
  handler!: string

  @Property({ name: 'level', type: 'text' })
  level: string = 'info'

  @Property({ name: 'entity_type', type: 'text', nullable: true })
  entityType?: string | null

  @Property({ name: 'record_id', type: 'text', nullable: true })
  recordId?: string | null

  @Property({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId?: string | null

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'message', type: 'text' })
  message!: string

  @Property({ name: 'details', type: 'json', nullable: true })
  details?: any | null

  @Property({ name: 'occurred_at', type: Date, onCreate: () => new Date() })
  occurredAt: Date = new Date()
}

/**
 * Compact `search_tokens` physical table descriptor (non-ORM).
 *
 * Intentionally a plain exported class (no `@Entity` decorator) so:
 * 1. `entity-ids.ts` preserves `E.query_index.search_token` in `entities.ids.generated.ts`;
 * 2. MikroORM v7 `MetadataDiscovery` ignores it while `@Entity()` classes coexist;
 * 3. `yarn db:generate` never emits a surrogate PK index or drifts on covering `INCLUDE ("entity_id")`;
 * 4. `query_index/database.ts` `storageTables` registers `search_tokens`, `search_tokens_v2`,
 *    and `search_tokens_legacy` cleanly in Enterprise RLS inventory with zero ORM collision.
 *
 * Physical DDL and indexes (`search_tokens_covering_lookup_idx`, `search_tokens_entity_idx`,
 * `search_tokens_presence_idx`) are owned by `Migration20261208000000_query_index_compact_search_tokens`.
 */
export class SearchToken {
  tokenHash!: string
  createdAt: Date = new Date()
  tenantId?: string | null
  organizationId?: string | null
  entityId!: string
  field!: number
  entityType!: number
  keyVersion: number = 0
}

@Entity({ tableName: 'search_token_entity_types' })
export class SearchTokenEntityType {
  @PrimaryKey({ type: 'smallint', generated: 'by default as identity' })
  id!: number

  @Property({ name: 'name', type: 'text' })
  @Unique({ name: 'search_token_entity_types_name_unique' })
  name!: string

  @Property({ name: 'created_at', type: Date, defaultRaw: 'now()', onCreate: () => new Date() })
  createdAt: Date = new Date()
}

@Entity({ tableName: 'search_token_fields' })
export class SearchTokenField {
  @PrimaryKey({ type: 'integer', generated: 'by default as identity' })
  id!: number

  @Property({ name: 'name', type: 'text' })
  @Unique({ name: 'search_token_fields_name_unique' })
  name!: string

  @Property({ name: 'created_at', type: Date, defaultRaw: 'now()', onCreate: () => new Date() })
  createdAt: Date = new Date()
}

@Entity({ tableName: 'search_token_backfill_state' })
export class SearchTokenBackfillState {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'scope_key', type: 'text' })
  @Unique({ name: 'search_token_backfill_state_scope_key_unique' })
  scopeKey!: string

  @Property({ name: 'phase', type: 'text' })
  phase!: string

  @Property({ name: 'entity_type', type: 'text', nullable: true })
  entityType?: string | null

  @Property({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId?: string | null

  @Property({ name: 'partition_index', type: 'smallint', default: 0 })
  partitionIndex: number = 0

  @Property({ name: 'partition_count', type: 'smallint', default: 1 })
  partitionCount: number = 1

  @Property({ name: 'last_entity_id', type: 'uuid', nullable: true })
  lastEntityId?: string | null

  @Property({ name: 'target_key_version', type: 'smallint', nullable: true })
  targetKeyVersion?: number | null

  @Property({ name: 'records_processed', type: 'bigint', default: 0 })
  recordsProcessed: string = '0'

  @Property({ name: 'tokens_written', type: 'bigint', default: 0 })
  tokensWritten: string = '0'

  @Property({ name: 'error_message', type: 'text', nullable: true })
  errorMessage?: string | null

  @Property({ name: 'started_at', type: Date, defaultRaw: 'now()', onCreate: () => new Date() })
  startedAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, defaultRaw: 'now()', onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'completed_at', type: Date, nullable: true })
  completedAt?: Date | null
}
