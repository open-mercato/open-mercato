import { Entity, Index, PrimaryKey, Property } from '@mikro-orm/decorators/legacy'
import type { CustomEntityPrivacyPolicy } from '@open-mercato/shared/modules/entities'

// Definitions of custom fields scoped to an entity type and organization
@Entity({ tableName: 'custom_field_defs' })
@Index({
  name: 'cf_defs_entity_tenant_org_idx',
  properties: ['entityId', 'tenantId', 'organizationId'],
})
@Index({
  name: 'cf_defs_entity_tenant_idx',
  properties: ['entityId', 'tenantId'],
})
@Index({
  name: 'cf_defs_entity_org_idx',
  properties: ['entityId', 'organizationId'],
})
@Index({
  name: 'cf_defs_entity_global_idx',
  properties: ['entityId'],
})
@Index({
  name: 'cf_defs_entity_key_scope_idx',
  properties: ['entityId', 'key', 'tenantId', 'organizationId'],
})
export class CustomFieldDef {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  // Entity identifier: '<module>:<entity>'
  @Property({ name: 'entity_id', type: 'text' })
  entityId!: string

  // Organization scope (nullable for global)
  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  // Tenant scope (nullable for global)
  @Property({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId?: string | null

  // Unique key within entity scope
  @Property({ type: 'text' })
  @Index({ name: 'cf_defs_entity_key_idx' })
  key!: string

  // Field kind: text|multiline|integer|float|boolean|select|currency
  @Property({ type: 'text' })
  kind!: string

  // Optional select options or metadata in JSON
  @Property({ name: 'config_json', type: 'json', nullable: true })
  configJson?: any

  @Property({ name: 'is_active', type: 'boolean', default: true })
  isActive: boolean = true

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

@Entity({ tableName: 'custom_field_entity_configs' })
@Index({
  name: 'cf_entity_cfgs_entity_scope_idx',
  properties: ['entityId', 'tenantId', 'organizationId'],
})
@Index({
  name: 'cf_entity_cfgs_entity_tenant_idx',
  properties: ['entityId', 'tenantId'],
})
@Index({
  name: 'cf_entity_cfgs_entity_org_idx',
  properties: ['entityId', 'organizationId'],
})
export class CustomFieldEntityConfig {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'entity_id', type: 'text' })
  entityId!: string

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId?: string | null

  @Property({ name: 'config_json', type: 'jsonb', nullable: true })
  configJson?: Record<string, unknown> | null

  @Property({ name: 'is_active', type: 'boolean', default: true })
  isActive: boolean = true

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

// User-defined logical entities registry (for dynamic data types)
@Entity({ tableName: 'custom_entities' })
@Index({ name: 'custom_entities_unique_idx', properties: ['entityId', 'organizationId', 'tenantId'], options: { unique: true } })
export class CustomEntity {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  // Identifier: '<module>:<entity>' (snake_case entity part preferred)
  @Property({ name: 'entity_id', type: 'text' })
  entityId!: string

  @Property({ type: 'text' })
  label!: string

  @Property({ type: 'text', nullable: true })
  description?: string | null

  // Preferred display label field for relation options (e.g., 'name')
  @Property({ name: 'label_field', type: 'text', nullable: true })
  labelField?: string | null

  // Default editor preference for multiline custom fields
  // Allowed: 'markdown' | 'simpleMarkdown' | 'htmlRichText' | 'plain'
  @Property({ name: 'default_editor', type: 'text', nullable: true })
  defaultEditor?: string | null

  // Whether to show this entity in the sidebar navigation
  @Property({ name: 'show_in_sidebar', type: 'boolean', default: false })
  showInSidebar: boolean = false

  // When true, records require an explicit per-entity ACL grant
  // (entities.records.<entity_id>.view/.manage) beyond the coarse
  // entities.records.* feature. Defaults to unrestricted for backward compat.
  @Property({ name: 'access_restricted', type: 'boolean', default: false })
  accessRestricted: boolean = false

  // Explicit GDPR privacy classification and subject-ownership policy.
  // Null means unclassified (existing records default to unclassified and fail closed on erasure).
  @Property({ name: 'privacy_policy_json', type: 'jsonb', nullable: true })
  privacyPolicyJson?: CustomEntityPrivacyPolicy | null

  // Note: Per-field UI preferences (list visibility, filter visibility, form editability)
  // are stored in CustomFieldDef.configJson, not at entity level.

  // Optional org/tenant scoping
  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId?: string | null

  @Property({ name: 'is_active', type: 'boolean', default: true })
  isActive: boolean = true

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

// Storage for custom entity records (JSONB document store)
@Entity({ tableName: 'custom_entities_storage' })
@Index({ name: 'custom_entities_storage_unique_idx', properties: ['entityType', 'entityId', 'organizationId'], options: { unique: true } })
export class CustomEntityStorage {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'entity_type', type: 'text' })
  entityType!: string

  @Property({ name: 'entity_id', type: 'text' })
  entityId!: string

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId?: string | null

  @Property({ name: 'doc', type: 'json' })
  doc!: any

  @Property({ name: 'anonymized_at', type: Date, nullable: true })
  anonymizedAt?: Date | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

// Values for custom fields (EAV); recordId is a text to support any PK
@Entity({ tableName: 'custom_field_values' })
@Index({
  name: 'cf_values_entity_record_tenant_idx',
  properties: ['entityId', 'recordId', 'tenantId'],
})
// The logical key of a value row. Non-unique on purpose: a multi-value custom field
// legitimately stores one row per selected value, all sharing this tuple, so the
// invariant "one live row per single-value field" is enforced by the write path in
// lib/helpers.ts rather than by a constraint. This index backs that write path's
// scope-reconciliation lookup and the reader join, which matches entity_id +
// record_id + field_key without pinning organization_id.
@Index({
  name: 'cf_values_entity_record_key_idx',
  properties: ['entityId', 'recordId', 'fieldKey'],
})
export class CustomFieldValue {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'entity_id', type: 'text' })
  entityId!: string

  // Text to support int/uuid PKs equally
  @Property({ name: 'record_id', type: 'text' })
  recordId!: string

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId?: string | null

  // Field key for lookup; resolves to a CustomFieldDef
  @Property({ name: 'field_key', type: 'text' })
  @Index({ name: 'cf_values_entity_record_field_idx' })
  fieldKey!: string

  // One of the following value columns is used based on kind
  @Property({ name: 'value_text', type: 'text', nullable: true })
  valueText?: string | null

  @Property({ name: 'value_multiline', type: 'text', nullable: true })
  valueMultiline?: string | null

  @Property({ name: 'value_int', type: 'int', nullable: true })
  valueInt?: number | null

  @Property({ name: 'value_float', type: 'float', nullable: true })
  valueFloat?: number | null

  @Property({ name: 'value_bool', type: 'boolean', nullable: true })
  valueBool?: boolean | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

// Encryption maps declared per entity/tenant/organization
@Entity({ tableName: 'encryption_maps' })
@Index({
  name: 'encryption_maps_entity_scope_idx',
  properties: ['entityId', 'tenantId', 'organizationId'],
})
@Index({
  name: 'encryption_maps_active_scope_idx',
  expression:
    'create index "encryption_maps_active_scope_idx" on "encryption_maps" ("tenant_id", "organization_id", "created_at", "id") where is_active = true and deleted_at is null',
})
@Index({
  name: 'encryption_maps_entity_scope_live_unique',
  expression:
    'create unique index "encryption_maps_entity_scope_live_unique" on "encryption_maps" ("entity_id", "tenant_id", "organization_id") nulls not distinct where deleted_at is null',
})
export class EncryptionMap {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'entity_id', type: 'text' })
  entityId!: string

  @Property({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId?: string | null

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'fields_json', type: 'jsonb', nullable: true })
  fieldsJson?: Array<{ field: string; hashField?: string | null }> | null

  @Property({ name: 'is_active', type: 'boolean', default: true })
  isActive: boolean = true

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}
