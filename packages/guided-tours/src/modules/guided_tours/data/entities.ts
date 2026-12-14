import { OptionalProps } from '@mikro-orm/core'
import { Entity, Index, PrimaryKey, Property } from '@mikro-orm/decorators/legacy'

export type GuidedTourStateStatus = 'in_progress' | 'completed' | 'dismissed'

@Entity({ tableName: 'guided_tour_states' })
@Index({
  name: 'guided_tour_states_scope_user_tour_uq',
  expression:
    'create unique index "guided_tour_states_scope_user_tour_uq" on "guided_tour_states" ("tenant_id", "organization_id", "user_id", "tour_id") where deleted_at is null',
})
export class GuidedTourState {
  [OptionalProps]?: 'stepKey' | 'startedAt' | 'completedAt' | 'dismissedAt' | 'createdAt' | 'updatedAt' | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'user_id', type: 'uuid' })
  userId!: string

  @Property({ name: 'tour_id', type: 'text' })
  tourId!: string

  @Property({ name: 'tour_version', type: 'int' })
  tourVersion!: number

  @Property({ name: 'status', type: 'text' })
  status!: GuidedTourStateStatus

  @Property({ name: 'step_key', type: 'text', nullable: true })
  stepKey?: string | null

  @Property({ name: 'started_at', type: Date, nullable: true })
  startedAt?: Date | null

  @Property({ name: 'completed_at', type: Date, nullable: true })
  completedAt?: Date | null

  @Property({ name: 'dismissed_at', type: Date, nullable: true })
  dismissedAt?: Date | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}
