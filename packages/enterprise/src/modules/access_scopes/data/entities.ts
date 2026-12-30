import { OptionalProps } from '@mikro-orm/core'
import { Entity, Index, PrimaryKey, Property, Unique } from '@mikro-orm/decorators/legacy'

export type AccessScopeGrantSubjectKind = 'role_assignment' | 'role' | 'user'
export type AccessScopeGrantSource = 'manual' | 'sso' | 'integration'
export type AccessScopeRestrictions = Record<string, string[]>

@Entity({ tableName: 'access_scope_grants' })
@Index({
  name: 'access_scope_grants_subject_idx',
  expression:
    `create index "access_scope_grants_subject_idx" on "access_scope_grants" ("tenant_id", "subject_kind", "subject_id", "role_id") where deleted_at is null`,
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
    | 'roleId'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'subject_kind', type: 'text' })
  subjectKind!: AccessScopeGrantSubjectKind

  @Property({ name: 'subject_id', type: 'uuid' })
  subjectId!: string

  @Property({ name: 'role_id', type: 'uuid', nullable: true })
  roleId: string | null = null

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

export type AccessScopeVisibilityRule = 'open' | 'restricted'

@Entity({ tableName: 'access_scope_visibility_policies' })
@Index({
  name: 'access_scope_visibility_policies_tenant_entity_uidx',
  expression:
    `create unique index "access_scope_visibility_policies_tenant_entity_uidx" on "access_scope_visibility_policies" ("tenant_id", "entity_id") where deleted_at is null`,
})
export class AccessScopeVisibilityPolicy {
  [OptionalProps]?:
    | 'createdAt'
    | 'updatedAt'
    | 'deletedAt'
    | 'readRule'
    | 'readIncludeTeam'
    | 'readIncludeSubordinates'
    | 'writeRule'
    | 'writeIncludeTeam'
    | 'writeIncludeSubordinates'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'entity_id', type: 'text' })
  entityId!: string

  @Property({ name: 'read_rule', type: 'text', default: 'open' })
  readRule: AccessScopeVisibilityRule = 'open'

  @Property({ name: 'read_include_team', type: 'boolean', default: false })
  readIncludeTeam: boolean = false

  @Property({ name: 'read_include_subordinates', type: 'boolean', default: false })
  readIncludeSubordinates: boolean = false

  @Property({ name: 'write_rule', type: 'text', nullable: true })
  writeRule: AccessScopeVisibilityRule | null = null

  @Property({ name: 'write_include_team', type: 'boolean', nullable: true })
  writeIncludeTeam: boolean | null = null

  @Property({ name: 'write_include_subordinates', type: 'boolean', nullable: true })
  writeIncludeSubordinates: boolean | null = null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt: Date | null = null
}

export type AccessScopeReportingLineSource = 'manual' | 'sso' | 'integration'

@Entity({ tableName: 'access_scope_reporting_lines' })
@Index({
  name: 'access_scope_reporting_lines_tenant_user_uidx',
  expression:
    `create unique index "access_scope_reporting_lines_tenant_user_uidx" on "access_scope_reporting_lines" ("tenant_id", "user_id") where deleted_at is null`,
})
@Index({
  name: 'access_scope_reporting_lines_tenant_manager_idx',
  expression:
    `create index "access_scope_reporting_lines_tenant_manager_idx" on "access_scope_reporting_lines" ("tenant_id", "manager_user_id") where deleted_at is null`,
})
export class AccessScopeReportingLine {
  [OptionalProps]?: 'createdAt' | 'updatedAt' | 'deletedAt' | 'source'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'user_id', type: 'uuid' })
  userId!: string

  @Property({ name: 'manager_user_id', type: 'uuid' })
  managerUserId!: string

  @Property({ name: 'source', type: 'text', default: 'manual' })
  source: AccessScopeReportingLineSource = 'manual'

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt: Date | null = null
}

@Entity({ tableName: 'access_scope_reporting_closure' })
@Unique({
  name: 'access_scope_reporting_closure_edge_uidx',
  properties: ['tenantId', 'ancestorUserId', 'descendantUserId'],
})
@Index({
  name: 'access_scope_reporting_closure_descendant_idx',
  properties: ['tenantId', 'descendantUserId'],
})
export class AccessScopeReportingClosure {
  [OptionalProps]?: 'id'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'ancestor_user_id', type: 'uuid' })
  ancestorUserId!: string

  @Property({ name: 'descendant_user_id', type: 'uuid' })
  descendantUserId!: string

  @Property({ name: 'depth', type: 'integer' })
  depth!: number
}

export type AccessScopeRecordAssignmentRelation = 'owner' | 'assignee'

@Entity({ tableName: 'access_scope_record_assignments' })
@Index({
  name: 'access_scope_record_assignments_record_idx',
  expression:
    `create index "access_scope_record_assignments_record_idx" on "access_scope_record_assignments" ("tenant_id", "entity_id", "record_id") where deleted_at is null`,
})
@Index({
  name: 'access_scope_record_assignments_owner_uidx',
  expression:
    `create unique index "access_scope_record_assignments_owner_uidx" on "access_scope_record_assignments" ("tenant_id", "entity_id", "record_id") where deleted_at is null and relation = 'owner'`,
})
@Index({
  name: 'access_scope_record_assignments_assignee_user_uidx',
  expression:
    `create unique index "access_scope_record_assignments_assignee_user_uidx" on "access_scope_record_assignments" ("tenant_id", "entity_id", "record_id", "user_id") where deleted_at is null and relation = 'assignee' and user_id is not null`,
})
@Index({
  name: 'access_scope_record_assignments_assignee_team_uidx',
  expression:
    `create unique index "access_scope_record_assignments_assignee_team_uidx" on "access_scope_record_assignments" ("tenant_id", "entity_id", "record_id", "team_id") where deleted_at is null and relation = 'assignee' and team_id is not null`,
})
@Index({
  name: 'access_scope_record_assignments_user_idx',
  expression:
    `create index "access_scope_record_assignments_user_idx" on "access_scope_record_assignments" ("tenant_id", "entity_id", "user_id", "relation") where deleted_at is null`,
})
export class AccessScopeRecordAssignment {
  [OptionalProps]?: 'createdAt' | 'updatedAt' | 'deletedAt' | 'organizationId' | 'userId' | 'teamId' | 'relation' | 'assignedByUserId'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId: string | null = null

  @Property({ name: 'entity_id', type: 'text' })
  entityId!: string

  @Property({ name: 'record_id', type: 'uuid' })
  recordId!: string

  @Property({ name: 'user_id', type: 'uuid', nullable: true })
  userId: string | null = null

  @Property({ name: 'team_id', type: 'uuid', nullable: true })
  teamId: string | null = null

  @Property({ name: 'relation', type: 'text', default: 'assignee' })
  relation: AccessScopeRecordAssignmentRelation = 'assignee'

  @Property({ name: 'assigned_by_user_id', type: 'text', nullable: true })
  assignedByUserId: string | null = null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt: Date | null = null
}

export type AccessScopeRecordShareGranteeKind = 'user' | 'team' | 'role'
export type AccessScopeRecordShareAccess = 'read' | 'edit'
export type AccessScopeRecordShareSource = 'manual' | 'integration'

@Entity({ tableName: 'access_scope_record_shares' })
@Index({
  name: 'access_scope_record_shares_live_uidx',
  expression:
    `create unique index "access_scope_record_shares_live_uidx" on "access_scope_record_shares" ("tenant_id", "entity_id", "record_id", "grantee_kind", "grantee_id") where deleted_at is null`,
})
@Index({
  name: 'access_scope_record_shares_grantee_idx',
  expression:
    `create index "access_scope_record_shares_grantee_idx" on "access_scope_record_shares" ("tenant_id", "entity_id", "grantee_kind", "grantee_id") where deleted_at is null`,
})
export class AccessScopeRecordShare {
  [OptionalProps]?: 'createdAt' | 'updatedAt' | 'deletedAt' | 'organizationId' | 'access' | 'sharedByUserId' | 'source' | 'note'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId: string | null = null

  @Property({ name: 'entity_id', type: 'text' })
  entityId!: string

  @Property({ name: 'record_id', type: 'uuid' })
  recordId!: string

  @Property({ name: 'grantee_kind', type: 'text' })
  granteeKind!: AccessScopeRecordShareGranteeKind

  @Property({ name: 'grantee_id', type: 'uuid' })
  granteeId!: string

  @Property({ name: 'access', type: 'text', default: 'read' })
  access: AccessScopeRecordShareAccess = 'read'

  @Property({ name: 'shared_by_user_id', type: 'text', nullable: true })
  sharedByUserId: string | null = null

  @Property({ name: 'source', type: 'text', default: 'manual' })
  source: AccessScopeRecordShareSource = 'manual'

  @Property({ name: 'note', type: 'text', nullable: true })
  note: string | null = null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt: Date | null = null
}

export type AccessScopeFieldPolicyAccess = 'read_only' | 'masked' | 'hidden'

@Entity({ tableName: 'access_scope_field_policies' })
@Index({
  name: 'access_scope_field_policies_tenant_entity_field_uidx',
  expression:
    `create unique index "access_scope_field_policies_tenant_entity_field_uidx" on "access_scope_field_policies" ("tenant_id", "entity_id", "field") where deleted_at is null`,
})
export class AccessScopeFieldPolicy {
  [OptionalProps]?:
    | 'createdAt'
    | 'updatedAt'
    | 'deletedAt'
    | 'maskRule'
    | 'revealFeatures'
    | 'editFeatures'
    | 'revealRequiresAction'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'entity_id', type: 'text' })
  entityId!: string

  @Property({ name: 'field', type: 'text' })
  field!: string

  @Property({ name: 'default_access', type: 'text' })
  defaultAccess!: AccessScopeFieldPolicyAccess

  @Property({ name: 'mask_rule', type: 'jsonb', nullable: true })
  maskRule: Record<string, unknown> | null = null

  @Property({ name: 'reveal_features', type: 'jsonb', default: '[]' })
  revealFeatures: string[] = []

  @Property({ name: 'edit_features', type: 'jsonb', default: '[]' })
  editFeatures: string[] = []

  @Property({ name: 'reveal_requires_action', type: 'boolean', default: false })
  revealRequiresAction: boolean = false

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt: Date | null = null
}
