import { Entity, Index, PrimaryKey, Property } from '@mikro-orm/decorators/legacy'

@Entity({ tableName: 'entity_translations' })
@Index({ name: 'entity_translations_type_tenant_idx', properties: ['entityType', 'tenantId'] })
export class EntityTranslation {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'entity_type', type: 'text' })
  @Index({ name: 'entity_translations_type_idx' })
  entityType!: string

  @Property({ name: 'entity_id', type: 'text' })
  @Index({ name: 'entity_translations_entity_idx' })
  entityId!: string

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId?: string | null

  @Property({ name: 'translations', type: 'jsonb' })
  translations!: Record<string, Record<string, unknown>>

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

@Entity({ tableName: 'entity_translation_reindex_outbox' })
@Index({
  name: 'entity_translation_reindex_outbox_scope_uq',
  expression: `create unique index "entity_translation_reindex_outbox_scope_uq" on "entity_translation_reindex_outbox" ("entity_type", "entity_id", coalesce("organization_id", '00000000-0000-0000-0000-000000000000'::uuid), coalesce("tenant_id", '00000000-0000-0000-0000-000000000000'::uuid))`,
})
@Index({ name: 'entity_translation_reindex_outbox_tenant_due_idx', properties: ['tenantId', 'nextAttemptAt'] })
@Index({ name: 'entity_translation_reindex_outbox_due_idx', properties: ['nextAttemptAt'] })
export class EntityTranslationReindexOutbox {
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

  @Property({ name: 'event_id', type: 'text' })
  eventId!: 'translations.translation.updated' | 'translations.translation.deleted'

  @Property({ name: 'dispatch_token', type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  dispatchToken!: string

  @Property({ name: 'attempts', type: 'integer', default: 0 })
  attempts: number = 0

  @Property({ name: 'last_error', type: 'text', nullable: true })
  lastError?: string | null

  @Property({ name: 'next_attempt_at', type: Date, defaultRaw: 'now()' })
  nextAttemptAt: Date = new Date()

  @Property({ name: 'created_at', type: Date, defaultRaw: 'now()', onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, defaultRaw: 'now()', onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}
