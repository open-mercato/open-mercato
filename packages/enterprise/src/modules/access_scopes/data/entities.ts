import { OptionalProps } from '@mikro-orm/core'
import { Entity, Index, PrimaryKey, Property } from '@mikro-orm/decorators/legacy'

export type AccessScopeGrantSubjectKind = 'role_assignment' | 'role' | 'user'
export type AccessScopeGrantSource = 'manual' | 'sso' | 'integration'
export type AccessScopeRestrictions = Record<string, string[]>

@Entity({ tableName: 'access_scope_grants' })
@Index({
  name: 'access_scope_grants_subject_idx',
  expression:
    `create index "access_scope_grants_subject_idx" on "access_scope_grants" ("tenant_id", "subject_kind", "subject_id") where deleted_at is null`,
})
export class AccessScopeGrant {
  [OptionalProps]?:
    | 'createdAt'
    | 'updatedAt'
    | 'deletedAt'
    | 'featurePatterns'
    | 'organizationIds'
    | 'includeDescendants'
    | 'replacesGeneral'
    | 'restrictions'
    | 'source'
    | 'note'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'subject_kind', type: 'text' })
  subjectKind!: AccessScopeGrantSubjectKind

  @Property({ name: 'subject_id', type: 'uuid' })
  subjectId!: string

  @Property({ name: 'feature_patterns', type: 'jsonb', nullable: true })
  featurePatterns: string[] | null = null

  @Property({ name: 'organization_ids', type: 'jsonb', nullable: true })
  organizationIds: string[] | null = null

  @Property({ name: 'include_descendants', type: 'boolean', default: false })
  includeDescendants: boolean = false

  @Property({ name: 'replaces_general', type: 'boolean', default: false })
  replacesGeneral: boolean = false

  @Property({ name: 'restrictions', type: 'jsonb', default: '{}' })
  restrictions: AccessScopeRestrictions = {}

  @Property({ name: 'source', type: 'text', default: 'manual' })
  source: AccessScopeGrantSource = 'manual'

  @Property({ name: 'note', type: 'text', nullable: true })
  note: string | null = null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt: Date | null = null
}

export type AccessScopeCustomDimensionValueSource = 'dictionary' | 'text'

@Entity({ tableName: 'access_scope_dimensions' })
@Index({
  name: 'access_scope_dimensions_tenant_code_uidx',
  expression:
    `create unique index "access_scope_dimensions_tenant_code_uidx" on "access_scope_dimensions" ("tenant_id", "code") where deleted_at is null`,
})
export class AccessScopeDimension {
  [OptionalProps]?: 'createdAt' | 'updatedAt' | 'deletedAt' | 'dictionaryId' | 'multiValue'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'code', type: 'text' })
  code!: string

  @Property({ name: 'label', type: 'text' })
  label!: string

  @Property({ name: 'value_source', type: 'text' })
  valueSource!: AccessScopeCustomDimensionValueSource

  @Property({ name: 'dictionary_id', type: 'uuid', nullable: true })
  dictionaryId: string | null = null

  @Property({ name: 'multi_value', type: 'boolean', default: true })
  multiValue: boolean = true

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt: Date | null = null
}
