import { OptionalProps } from '@mikro-orm/core'
import { Entity, Index, PrimaryKey, Property, Unique } from '@mikro-orm/decorators/legacy'

@Entity({ tableName: 'posting_rules_cost_centers' })
@Index({
  name: 'posting_rules_cost_centers_scope_idx',
  properties: ['organizationId', 'tenantId'],
})
@Unique({
  name: 'posting_rules_cost_centers_scope_code_unique',
  properties: ['organizationId', 'tenantId', 'code'],
  where: `"deleted_at" is null`,
})
export class CostCenter {
  [OptionalProps]?: 'isActive' | 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ type: 'text' })
  code!: string

  @Property({ type: 'text' })
  name!: string

  @Property({ name: 'is_active', type: 'boolean', default: true })
  isActive: boolean = true

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

@Entity({ tableName: 'posting_rules_default_account_posting_rules' })
@Index({
  name: 'posting_rules_default_account_posting_rules_scope_idx',
  properties: ['organizationId', 'tenantId'],
})
@Unique({
  name: 'posting_rules_default_account_posting_rules_source_unique',
  properties: ['organizationId', 'tenantId', 'sourceAccountId'],
})
export class DefaultAccountPostingRule {
  [OptionalProps]?: 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'source_account_id', type: 'uuid' })
  sourceAccountId!: string

  @Property({ name: 'target_account_id', type: 'uuid' })
  targetAccountId!: string

  @Property({ name: 'default_cost_center_id', type: 'uuid', nullable: true })
  defaultCostCenterId?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

@Entity({ tableName: 'posting_rules_settings' })
@Unique({
  name: 'posting_rules_settings_scope_unique',
  properties: ['organizationId', 'tenantId'],
})
export class PostingRulesSettings {
  [OptionalProps]?: 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'clearing_account_id', type: 'uuid', nullable: true })
  clearingAccountId?: string | null

  @Property({ name: 'unallocated_cost_account_id', type: 'uuid', nullable: true })
  unallocatedCostAccountId?: string | null

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}
