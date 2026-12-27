import { Entity, PrimaryKey, Property, Unique } from '@mikro-orm/decorators/legacy'
import type { DashboardLayoutItem } from '@open-mercato/shared/modules/dashboard/widgets'
import type { DashboardLayoutState } from '../lib/layoutState'

@Entity({ tableName: 'dashboard_layouts' })
@Unique({ properties: ['userId', 'tenantId', 'organizationId'] })
export class DashboardLayout {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'user_id', type: 'uuid' })
  userId!: string

  @Property({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId?: string | null

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'layout_json', type: 'json', default: [] })
  layoutJson: DashboardLayoutItem[] | DashboardLayoutState = []

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date(), nullable: true })
  updatedAt?: Date | null

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

@Entity({ tableName: 'dashboard_view_shares' })
export class DashboardViewShare {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId?: string | null

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'owner_user_id', type: 'uuid' })
  ownerUserId!: string

  @Property({ name: 'preset_id', type: 'text' })
  presetId!: string

  @Property({ name: 'recipient_user_id', type: 'uuid', nullable: true })
  recipientUserId?: string | null

  @Property({ name: 'recipient_role_id', type: 'uuid', nullable: true })
  recipientRoleId?: string | null

  @Property({ name: 'is_default', type: 'boolean', default: false })
  isDefault = false

  // A row with hidden_at set and recipient_user_id = viewer acts as a per-user
  // "hide this view" marker, covering role-delivered shares as well.
  @Property({ name: 'hidden_at', type: Date, nullable: true })
  hiddenAt?: Date | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date(), nullable: true })
  updatedAt?: Date | null

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

@Entity({ tableName: 'dashboard_attention_states' })
@Unique({ properties: ['userId', 'ruleId', 'tenantId', 'organizationId'] })
export class DashboardAttentionState {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId?: string | null

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'user_id', type: 'uuid' })
  userId!: string

  @Property({ name: 'rule_id', type: 'text' })
  ruleId!: string

  @Property({ name: 'state', type: 'text' })
  state!: 'snoozed' | 'dismissed'

  @Property({ name: 'snoozed_until', type: Date, nullable: true })
  snoozedUntil?: Date | null

  @Property({ name: 'count_at_state', type: 'integer', default: 0 })
  countAtState = 0

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  // The attention route advances this version under lock, even if a writer's clock is behind.
  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), nullable: true })
  updatedAt?: Date | null
}

@Entity({ tableName: 'dashboard_role_widgets' })
@Unique({ properties: ['roleId', 'tenantId', 'organizationId'] })
export class DashboardRoleWidgets {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'role_id', type: 'uuid' })
  roleId!: string

  @Property({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId?: string | null

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'widget_ids_json', type: 'json', default: [] })
  widgetIdsJson: string[] = []

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date(), nullable: true })
  updatedAt?: Date | null

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

@Entity({ tableName: 'dashboard_user_widgets' })
@Unique({ properties: ['userId', 'tenantId', 'organizationId'] })
export class DashboardUserWidgets {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'user_id', type: 'uuid' })
  userId!: string

  @Property({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId?: string | null

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'mode', type: 'text', default: 'inherit' })
  mode: 'inherit' | 'override' = 'inherit'

  @Property({ name: 'widget_ids_json', type: 'json', default: [] })
  widgetIdsJson: string[] = []

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date(), nullable: true })
  updatedAt?: Date | null

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}
