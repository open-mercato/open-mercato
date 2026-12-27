import { Collection, DateType, OptionalProps, type EntityManager, type EventArgs } from '@mikro-orm/core'
import { BeforeCreate, BeforeUpdate, Check, Embedded, Entity, Index, ManyToOne, OneToMany, OneToOne, PrimaryKey, Property, Unique } from '@mikro-orm/decorators/legacy'
import { ExactDecimalType } from '@open-mercato/shared/lib/db/exactDecimalType'
import { MoneyColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import type { DictionaryEntrySortMode } from '@open-mercato/core/modules/dictionaries/lib/entrySort'
import type { CalendarEventTypeBehavior } from '../calendar-event-types'
import type { InteractionBodyFormat } from './validators'
import { hashPersonPhoneDigits } from '../lib/personPhoneLookup'
import type { ContactPointKind } from '../lib/contactPoints/constants'

function nextRecordVersion(record: { updatedAt: Date }, em: EntityManager): Date {
  const prior = em.getUnitOfWork().getOriginalEntityData(record)?.updatedAt
  return new Date(Math.max(Date.now(), prior instanceof Date ? prior.getTime() + 1 : 0))
}

export type CustomerEntityKind = 'person' | 'company'
export type CustomerAddressFormat = 'line_first' | 'street_first'
export type CustomerDealValueMode = 'manual' | 'line_items'
export type CustomerDealLineDiscountType = 'none' | 'percent' | 'fixed'

@Entity({ tableName: 'customer_entities' })
@Index({ name: 'customer_entities_primary_email_hash_idx', properties: ['tenantId', 'organizationId', 'primaryEmailHash'] })
@Index({ name: 'customer_entities_relationship_health_hash_idx', properties: ['tenantId', 'organizationId', 'relationshipHealthHash'] })
@Index({ name: 'customer_entities_org_tenant_kind_idx', properties: ['organizationId', 'tenantId', 'kind'] })
@Index({
  name: 'customer_entities_phone_digits_hash_org_idx',
  properties: ['primaryPhoneDigitsHash', 'organizationId'],
})
@Index({
  name: 'idx_ce_tenant_org_person_id',
  expression:
    `create index "idx_ce_tenant_org_person_id" on "customer_entities" ("tenant_id", "organization_id", "id") where deleted_at is null and kind = 'person'`,
})
@Index({
  name: 'idx_ce_tenant_org_company_id',
  expression:
    `create index "idx_ce_tenant_org_company_id" on "customer_entities" ("tenant_id", "organization_id", "id") where deleted_at is null and kind = 'company'`,
})
@Index({
  name: 'idx_ce_tenant_company_id',
  expression:
    `create index "idx_ce_tenant_company_id" on "customer_entities" ("tenant_id", "id") where deleted_at is null and kind = 'company'`,
})
@Index({
  name: 'idx_ce_tenant_person_id',
  expression:
    `create index "idx_ce_tenant_person_id" on "customer_entities" ("tenant_id", "id") where deleted_at is null and kind = 'person'`,
})
export class CustomerEntity {
  [OptionalProps]?: 'isActive' | 'createdAt' | 'updatedAt' | 'deletedAt' | 'primaryEmailHash' | 'relationshipHealthHash'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ type: 'text' })
  kind!: CustomerEntityKind

  @Property({ name: 'display_name', type: 'text' })
  displayName!: string

  @Property({ type: 'text', nullable: true })
  description?: string | null

  @Property({ name: 'owner_user_id', type: 'uuid', nullable: true })
  ownerUserId?: string | null

  @Property({ name: 'created_by_user_id', type: 'uuid', nullable: true })
  createdByUserId?: string | null

  @Property({ name: 'primary_email', type: 'text', nullable: true })
  primaryEmail?: string | null

  @Property({ name: 'primary_email_hash', type: 'text', nullable: true, hidden: true })
  primaryEmailHash: string | null = null

  @Property({ name: 'primary_phone', type: 'text', nullable: true })
  primaryPhone?: string | null

  @Property({ name: 'primary_phone_digits_hash', type: 'text', nullable: true, hidden: true })
  primaryPhoneDigitsHash?: string | null

  @BeforeCreate()
  setPrimaryPhoneDigitsHash(): void {
    this.primaryPhoneDigitsHash = this.kind === 'person'
      ? hashPersonPhoneDigits(this.primaryPhone, this.organizationId)
      : null
  }

  @BeforeUpdate()
  updatePrimaryPhoneDigitsHash({ changeSet }: EventArgs<CustomerEntity>): void {
    const payload = changeSet?.payload
    if (payload && (
      Object.hasOwn(payload, 'primaryPhone')
      || Object.hasOwn(payload, 'organizationId')
      || Object.hasOwn(payload, 'kind')
    )) {
      this.setPrimaryPhoneDigitsHash()
    }
  }

  @Property({ name: 'status', type: 'text', nullable: true })
  status?: string | null

  @Property({ name: 'lifecycle_stage', type: 'text', nullable: true })
  lifecycleStage?: string | null

  @Property({ name: 'source', type: 'text', nullable: true })
  source?: string | null

  @Property({ name: 'temperature', type: 'text', nullable: true })
  temperature?: string | null

  @Property({ name: 'renewal_quarter', type: 'text', nullable: true })
  renewalQuarter?: string | null

  @Property({ name: 'relationship_health', type: 'text', nullable: true })
  relationshipHealth?: string | null

  @Property({ name: 'relationship_health_hash', type: 'text', nullable: true, hidden: true })
  relationshipHealthHash: string | null = null

  @Property({ name: 'next_interaction_at', type: Date, nullable: true })
  nextInteractionAt?: Date | null

  @Property({ name: 'next_interaction_name', type: 'text', nullable: true })
  nextInteractionName?: string | null

  @Property({ name: 'next_interaction_ref_id', type: 'text', nullable: true })
  nextInteractionRefId?: string | null

  @Property({ name: 'next_interaction_icon', type: 'text', nullable: true })
  nextInteractionIcon?: string | null

  @Property({ name: 'next_interaction_color', type: 'text', nullable: true })
  nextInteractionColor?: string | null

  @Property({ name: 'is_active', type: 'boolean', default: true })
  isActive: boolean = true

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({
    name: 'updated_at', type: Date,
    onUpdate: (record: CustomerEntity, em) => record.kind === 'company' ? nextRecordVersion(record, em) : new Date(),
  })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null

  @Property({ name: 'anonymized_at', type: Date, nullable: true })
  anonymizedAt?: Date | null

  @OneToOne(() => CustomerPersonProfile, (profile) => profile.entity, { nullable: true, mappedBy: 'entity' })
  personProfile?: CustomerPersonProfile | null

  @OneToOne(() => CustomerCompanyProfile, (profile) => profile.entity, { nullable: true, mappedBy: 'entity' })
  companyProfile?: CustomerCompanyProfile | null

  @OneToMany(() => CustomerCompanyRelationshipType, (assignment) => assignment.company, { hidden: true, cascade: [] })
  companyRelationshipTypes = new Collection<CustomerCompanyRelationshipType>(this)

  @OneToMany(() => CustomerAddress, (address) => address.entity)
  addresses = new Collection<CustomerAddress>(this)

  @OneToMany(() => CustomerActivity, (activity) => activity.entity)
  activities = new Collection<CustomerActivity>(this)

  @OneToMany(() => CustomerComment, (comment) => comment.entity)
  comments = new Collection<CustomerComment>(this)

  @OneToMany(() => CustomerTagAssignment, (assignment) => assignment.entity)
  tagAssignments = new Collection<CustomerTagAssignment>(this)

  @OneToMany(() => CustomerTodoLink, (link) => link.entity)
  todoLinks = new Collection<CustomerTodoLink>(this)

  @OneToMany(() => CustomerInteraction, (interaction) => interaction.entity)
  interactions = new Collection<CustomerInteraction>(this)

  @OneToMany(() => CustomerDealPersonLink, (link) => link.person)
  dealPersonLinks = new Collection<CustomerDealPersonLink>(this)

  @OneToMany(() => CustomerDealCompanyLink, (link) => link.company)
  dealCompanyLinks = new Collection<CustomerDealCompanyLink>(this)

  @OneToMany(() => CustomerPersonCompanyLink, (link) => link.person)
  personCompanyLinks = new Collection<CustomerPersonCompanyLink>(this)

  @OneToMany(() => CustomerPersonCompanyLink, (link) => link.company)
  linkedPeople = new Collection<CustomerPersonCompanyLink>(this)

  @OneToMany(() => CustomerPersonProfile, (person) => person.company)
  companyMembers = new Collection<CustomerPersonProfile>(this)
}

@Entity({ tableName: 'customer_people' })
@Index({ name: 'customer_people_org_tenant_idx', properties: ['organizationId', 'tenantId'] })
@Index({
  name: 'idx_customer_people_entity_id',
  expression:
    `create index "idx_customer_people_entity_id" on "customer_people" ("entity_id")`,
})
export class CustomerPersonProfile {
  [OptionalProps]?: 'doNotContact' | 'doNotEmail' | 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'first_name', type: 'text', nullable: true })
  firstName?: string | null

  @Property({ name: 'last_name', type: 'text', nullable: true })
  lastName?: string | null

  @Property({ name: 'preferred_name', type: 'text', nullable: true })
  preferredName?: string | null

  @Property({ name: 'job_title', type: 'text', nullable: true })
  jobTitle?: string | null

  @Property({ name: 'department', type: 'text', nullable: true })
  department?: string | null

  @Property({ name: 'seniority', type: 'text', nullable: true })
  seniority?: string | null

  @Property({ name: 'timezone', type: 'text', nullable: true })
  timezone?: string | null

  @Property({ name: 'linked_in_url', type: 'text', nullable: true })
  linkedInUrl?: string | null

  @Property({ name: 'twitter_url', type: 'text', nullable: true })
  twitterUrl?: string | null

  @Property({ name: 'do_not_contact', type: 'boolean', default: false })
  doNotContact: boolean = false

  @Property({ name: 'do_not_email', type: 'boolean', default: false })
  doNotEmail: boolean = false

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @OneToOne(() => CustomerEntity, (entity) => entity.personProfile, {
    fieldName: 'entity_id',
    owner: true,
  })
  entity!: CustomerEntity

  @ManyToOne(() => CustomerEntity, {
    fieldName: 'company_entity_id',
    nullable: true,
  })
  company?: CustomerEntity | null
}

@Entity({ tableName: 'customer_person_company_links' })
@Index({ name: 'customer_person_company_links_person_idx', properties: ['person'] })
@Index({ name: 'customer_person_company_links_company_idx', properties: ['company'] })
@Index({ name: 'customer_person_company_links_scope_idx', properties: ['organizationId', 'tenantId'] })
@Index({
  name: 'customer_person_company_links_active_unique',
  expression:
    `create unique index "customer_person_company_links_active_unique" on "customer_person_company_links" ("person_entity_id", "company_entity_id") where "deleted_at" is null`,
})
export class CustomerPersonCompanyLink {
  [OptionalProps]?: 'isPrimary' | 'employmentStatus' | 'createdAt' | 'updatedAt' | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'is_primary', type: 'boolean', default: false })
  isPrimary: boolean = false

  @Property({ name: 'employment_status', type: 'text', default: 'active' })
  employmentStatus: 'active' | 'ended' = 'active'

  @Property({ name: 'employment_ended_on', type: DateType, nullable: true })
  employmentEndedOn?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null

  @ManyToOne(() => CustomerEntity, { fieldName: 'person_entity_id' })
  person!: CustomerEntity

  @ManyToOne(() => CustomerEntity, { fieldName: 'company_entity_id' })
  company!: CustomerEntity
}

@Entity({ tableName: 'customer_companies' })
@Index({ name: 'customer_companies_domain_hash_idx', properties: ['tenantId', 'organizationId', 'domainHash'] })
@Index({ name: 'customer_companies_org_tenant_idx', properties: ['organizationId', 'tenantId'] })
@Index({ name: 'customer_companies_parent_company_idx', properties: ['parentCompanyId', 'tenantId', 'organizationId'] })
@Index({
  name: 'idx_customer_companies_entity_id',
  expression:
    `create index "idx_customer_companies_entity_id" on "customer_companies" ("entity_id")`,
})
export class CustomerCompanyProfile {
  [OptionalProps]?: 'createdAt' | 'updatedAt' | 'domainHash'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'legal_name', type: 'text', nullable: true })
  legalName?: string | null

  @Property({ name: 'brand_name', type: 'text', nullable: true })
  brandName?: string | null

  @Property({ name: 'domain', type: 'text', nullable: true })
  domain?: string | null

  @Property({ name: 'domain_hash', type: 'text', nullable: true, hidden: true })
  domainHash: string | null = null

  @Property({ name: 'website_url', type: 'text', nullable: true })
  websiteUrl?: string | null

  @Property({ name: 'industry', type: 'text', nullable: true })
  industry?: string | null

  @Property({ name: 'size_bucket', type: 'text', nullable: true })
  sizeBucket?: string | null

  @Property({ name: 'annual_revenue', type: ExactDecimalType, columnType: 'numeric', nullable: true })
  annualRevenue?: string | null

  @Property({ name: 'tax_id', type: 'text', nullable: true })
  taxId?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @OneToOne(() => CustomerEntity, (entity) => entity.companyProfile, {
    fieldName: 'entity_id',
    owner: true,
  })
  entity!: CustomerEntity

  @ManyToOne(() => CustomerEntity, {
    fieldName: 'parent_company_id',
    nullable: true,
    mapToPk: true,
    deleteRule: 'restrict',
    updateRule: 'cascade',
  })
  parentCompanyId?: string | null
}

@Entity({ tableName: 'customer_company_identifiers' })
@Index({
  name: 'customer_company_identifiers_company_idx',
  properties: ['tenantId', 'organizationId', 'companyEntityId', 'deletedAt', 'id'],
})
@Index({
  name: 'customer_company_identifiers_active_unique',
  expression: 'create unique index "customer_company_identifiers_active_unique" on "customer_company_identifiers" ("tenant_id", "organization_id", "category", "type", "country", "value_hash", "company_entity_id") nulls not distinct where "deleted_at" is null and "value_hash" is not null',
})
@Index({
  name: 'customer_company_identifiers_primary_unique',
  expression: 'create unique index "customer_company_identifiers_primary_unique" on "customer_company_identifiers" ("tenant_id", "organization_id", "company_entity_id") where "deleted_at" is null and "is_primary"',
})
@Check({
  name: 'customer_company_identifiers_category_chk',
  expression: `"category" = 'tax' or ("category" = 'registration' and not "is_primary")`,
})
@Check({
  name: 'customer_company_identifiers_country_chk',
  expression: `"country" is not null or ("category" = 'tax' and "type" = 'generic_tax')`,
})
@Check({
  name: 'customer_company_identifiers_hash_chk',
  expression: `"value_hash" is null or "value_hash" like 'v2:%'`,
})
export class CustomerCompanyIdentifier {
  [OptionalProps]?: 'isPrimary' | 'valueHash' | 'verifiedAt' | 'verificationSource' | 'createdAt' | 'updatedAt' | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @ManyToOne(() => CustomerEntity, {
    fieldName: 'company_entity_id',
    mapToPk: true,
    deleteRule: 'restrict',
    updateRule: 'cascade',
  })
  companyEntityId!: string

  @Property({ type: 'text' })
  category!: 'tax' | 'registration'

  @Property({ type: 'string', length: 64 })
  type!: string

  @Property({ type: 'string', length: 2, nullable: true })
  country!: string | null

  @Property({ type: 'text' })
  value!: string

  @Property({ name: 'raw_value', type: 'text' })
  rawValue!: string

  @Property({ name: 'value_hash', type: 'text', nullable: true, hidden: true })
  valueHash: string | null = null

  @Property({ name: 'normalization_version', type: 'integer' })
  normalizationVersion!: number

  @Property({ name: 'is_primary', type: 'boolean', default: false })
  isPrimary: boolean = false

  @Property({ name: 'verified_at', type: Date, nullable: true })
  verifiedAt: Date | null = null

  @Property({ name: 'verification_source', type: 'text', nullable: true })
  verificationSource: string | null = null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: nextRecordVersion })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt: Date | null = null
}

@Entity({ tableName: 'customer_company_relationship_types' })
@Index({ name: 'customer_company_relationship_types_scope_value_idx', properties: ['tenantId', 'organizationId', 'relationshipType'] })
@Unique({ name: 'customer_company_relationship_types_company_value_uq', properties: ['company', 'relationshipType'] })
export class CustomerCompanyRelationshipType {
  [OptionalProps]?: 'createdAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @ManyToOne(() => CustomerEntity, { fieldName: 'company_entity_id', updateRule: 'cascade', deleteRule: 'cascade' })
  company!: CustomerEntity

  @Property({ name: 'relationship_type', type: 'text' })
  relationshipType!: string

  @Property({ name: 'created_at', type: Date, defaultRaw: 'now()', onCreate: () => new Date() })
  createdAt: Date = new Date()
}

@Entity({ tableName: 'customer_deals' })
@Index({ name: 'customer_deals_org_tenant_idx', properties: ['organizationId', 'tenantId'] })
@Index({
  name: 'customer_deals_closed_at_idx',
  expression: 'create index "customer_deals_closed_at_idx" on "customer_deals" ("tenant_id", "organization_id", "closed_at") where "deleted_at" is null and "closed_at" is not null',
})
@Index({
  name: 'customer_deals_closure_stats_idx',
  properties: ['organizationId', 'tenantId', 'closureOutcome', 'updatedAt'],
})
@Index({
  name: 'customer_deals_type_idx',
  expression: 'create index "customer_deals_type_idx" on "customer_deals" ("tenant_id", "organization_id", "deal_type", "id") where "deleted_at" is null',
})
export class CustomerDeal {
  [OptionalProps]?: 'status' | 'valueMode' | 'createdAt' | 'updatedAt' | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ type: 'text' })
  title!: string

  @Property({ type: 'text', nullable: true })
  description?: string | null

  @Property({ name: 'status', type: 'text', default: 'open' })
  status: string = 'open'

  @Property({ name: 'pipeline_stage', type: 'text', nullable: true })
  pipelineStage?: string | null

  @Property({ name: 'pipeline_id', type: 'uuid', nullable: true })
  pipelineId?: string | null

  @Property({ name: 'pipeline_stage_id', type: 'uuid', nullable: true })
  pipelineStageId?: string | null

  @Property({ name: 'value_amount', type: ExactDecimalType, columnType: 'numeric', nullable: true })
  valueAmount?: string | null

  @Property({ name: 'value_currency', type: 'text', nullable: true })
  valueCurrency?: string | null

  @Property({ name: 'value_mode', type: 'text', default: 'manual' })
  valueMode: CustomerDealValueMode = 'manual'

  @Embedded(() => MoneyColumns, { prefix: 'calculated_value_', nullable: true })
  calculatedValue?: MoneyColumns | null

  @Property({ name: 'probability', type: 'int', nullable: true })
  probability?: number | null

  @Property({ name: 'expected_close_at', type: Date, nullable: true })
  expectedCloseAt?: Date | null

  @Property({ name: 'closed_at', type: Date, nullable: true })
  closedAt?: Date | null

  @Property({ name: 'owner_user_id', type: 'uuid', nullable: true })
  ownerUserId?: string | null

  @Property({ name: 'created_by_user_id', type: 'uuid', nullable: true })
  createdByUserId?: string | null

  @Property({ name: 'source', type: 'text', nullable: true })
  source?: string | null

  @Property({ name: 'deal_type', type: 'text', nullable: true })
  dealType?: string | null

  @Property({ name: 'closure_outcome', type: 'text', nullable: true })
  closureOutcome?: string | null

  @Property({ name: 'loss_reason_id', type: 'uuid', nullable: true })
  lossReasonId?: string | null

  @Property({ name: 'loss_notes', type: 'text', nullable: true })
  lossNotes?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: nextRecordVersion })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null

  @OneToMany(() => CustomerDealPersonLink, (link) => link.deal)
  people = new Collection<CustomerDealPersonLink>(this)

  @OneToMany(() => CustomerDealCompanyLink, (link) => link.deal)
  companies = new Collection<CustomerDealCompanyLink>(this)

  @OneToMany(() => CustomerActivity, (activity) => activity.deal)
  activities = new Collection<CustomerActivity>(this)

  @OneToMany(() => CustomerComment, (comment) => comment.deal)
  comments = new Collection<CustomerComment>(this)

  @OneToMany(() => CustomerDealStageTransition, (transition) => transition.deal)
  stageTransitions = new Collection<CustomerDealStageTransition>(this)
}

@Entity({ tableName: 'customer_deal_line_items' })
@Index({
  name: 'customer_deal_line_items_deal_idx',
  properties: ['tenantId', 'organizationId', 'dealId', 'deletedAt', 'position', 'id'],
})
@Check({
  name: 'customer_deal_line_items_discount_chk',
  expression: `("discount_type" = 'none' and "discount_percent" is null and "discount_amount" is null) or ("discount_type" = 'percent' and "discount_percent" is not null and "discount_amount" is null) or ("discount_type" = 'fixed' and "discount_percent" is null and "discount_amount" is not null)`,
})
export class CustomerDealLineItem {
  [OptionalProps]?: 'discountType' | 'createdAt' | 'updatedAt' | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @ManyToOne(() => CustomerDeal, {
    fieldName: 'deal_id',
    mapToPk: true,
    deleteRule: 'restrict',
    updateRule: 'cascade',
  })
  dealId!: string

  @Property({ type: 'text', nullable: true })
  source?: string | null

  @Property({ name: 'product_id', type: 'uuid', nullable: true })
  productId?: string | null

  @Property({ name: 'variant_id', type: 'uuid', nullable: true })
  variantId?: string | null

  @Property({ type: 'text' })
  name!: string

  @Property({ type: 'string', length: 100, nullable: true })
  sku?: string | null

  @Property({ type: ExactDecimalType, columnType: 'numeric(18,4)' })
  quantity!: string

  @Embedded(() => MoneyColumns, { prefix: 'unit_price_' })
  unitPrice!: MoneyColumns

  @Property({ name: 'discount_type', type: 'text', default: 'none' })
  discountType: CustomerDealLineDiscountType = 'none'

  @Property({ name: 'discount_percent', type: ExactDecimalType, columnType: 'numeric(7,4)', nullable: true })
  discountPercent?: string | null

  @Embedded(() => MoneyColumns, { prefix: 'discount_', nullable: true })
  discountAmount?: MoneyColumns | null

  @Embedded(() => MoneyColumns, { prefix: 'line_total_' })
  lineTotal!: MoneyColumns

  @Property({ type: 'integer' })
  position!: number

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: nextRecordVersion })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

@Entity({ tableName: 'customer_deal_line_create_receipts' })
@Unique({
  name: 'customer_deal_line_create_receipts_key_uq',
  properties: ['tenantId', 'organizationId', 'dealId', 'clientMutationId'],
})
export class CustomerDealLineCreateReceipt {
  [OptionalProps]?: 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @ManyToOne(() => CustomerDeal, {
    fieldName: 'deal_id',
    mapToPk: true,
    deleteRule: 'restrict',
    updateRule: 'cascade',
  })
  dealId!: string

  @Property({ name: 'client_mutation_id', type: 'uuid' })
  clientMutationId!: string

  @Property({ type: 'jsonb' })
  request!: Record<string, unknown>

  @Property({ type: 'jsonb' })
  response!: Record<string, unknown>

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

@Entity({ tableName: 'customer_deal_stage_transitions' })
@Index({ name: 'customer_deal_stage_transitions_deal_idx', properties: ['deal'] })
@Index({ name: 'customer_deal_stage_transitions_org_tenant_idx', properties: ['organizationId', 'tenantId'] })
@Unique({ name: 'customer_deal_stage_transitions_deal_stage_uq', properties: ['deal', 'stageId'] })
export class CustomerDealStageTransition {
  [OptionalProps]?: 'isActive' | 'createdAt' | 'updatedAt' | 'deletedAt' | 'transitionedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'pipeline_id', type: 'uuid' })
  pipelineId!: string

  @Property({ name: 'stage_id', type: 'uuid' })
  stageId!: string

  @Property({ name: 'stage_label', type: 'text' })
  stageLabel!: string

  @Property({ name: 'stage_order', type: 'int' })
  stageOrder!: number

  @Property({ name: 'transitioned_at', type: Date, onCreate: () => new Date() })
  transitionedAt: Date = new Date()

  @Property({ name: 'transitioned_by_user_id', type: 'uuid', nullable: true })
  transitionedByUserId?: string | null

  @Property({ name: 'is_active', type: 'boolean', default: true })
  isActive: boolean = true

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null

  @ManyToOne(() => CustomerDeal, { fieldName: 'deal_id' })
  deal!: CustomerDeal
}

@Entity({ tableName: 'customer_deal_people' })
@Index({ name: 'customer_deal_people_deal_idx', properties: ['deal'] })
@Index({ name: 'customer_deal_people_person_idx', properties: ['person'] })
@Index({
  name: 'customer_deal_people_primary_uq',
  expression:
    `create unique index "customer_deal_people_primary_uq" on "customer_deal_people" ("deal_id") where "is_primary"`,
})
@Unique({ name: 'customer_deal_people_unique', properties: ['deal', 'person'] })
export class CustomerDealPersonLink {
  [OptionalProps]?: 'isPrimary' | 'createdAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'role', type: 'text', nullable: true })
  participantRole?: string | null

  @Property({ name: 'is_primary', type: 'boolean', default: false })
  isPrimary: boolean = false

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @ManyToOne(() => CustomerDeal, { fieldName: 'deal_id' })
  deal!: CustomerDeal

  @ManyToOne(() => CustomerEntity, { fieldName: 'person_entity_id' })
  person!: CustomerEntity
}

@Entity({ tableName: 'customer_deal_companies' })
@Index({ name: 'customer_deal_companies_deal_idx', properties: ['deal'] })
@Index({ name: 'customer_deal_companies_company_idx', properties: ['company'] })
@Unique({ name: 'customer_deal_companies_unique', properties: ['deal', 'company'] })
export class CustomerDealCompanyLink {
  [OptionalProps]?: 'createdAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @ManyToOne(() => CustomerDeal, { fieldName: 'deal_id' })
  deal!: CustomerDeal

  @ManyToOne(() => CustomerEntity, { fieldName: 'company_entity_id' })
  company!: CustomerEntity
}

@Entity({ tableName: 'customer_activities' })
@Index({ name: 'customer_activities_org_tenant_idx', properties: ['organizationId', 'tenantId'] })
@Index({ name: 'customer_activities_entity_idx', properties: ['entity'] })
@Index({ name: 'customer_activities_entity_occurred_created_idx', properties: ['entity', 'occurredAt', 'createdAt'] })
export class CustomerActivity {
  [OptionalProps]?: 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'activity_type', type: 'text' })
  activityType!: string

  @Property({ name: 'subject', type: 'text', nullable: true })
  subject?: string | null

  @Property({ name: 'body', type: 'text', nullable: true })
  body?: string | null

  @Property({ name: 'occurred_at', type: Date, nullable: true })
  occurredAt?: Date | null

  @Property({ name: 'author_user_id', type: 'uuid', nullable: true })
  authorUserId?: string | null

  @Property({ name: 'appearance_icon', type: 'text', nullable: true })
  appearanceIcon?: string | null

  @Property({ name: 'appearance_color', type: 'text', nullable: true })
  appearanceColor?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @ManyToOne(() => CustomerEntity, { fieldName: 'entity_id' })
  entity!: CustomerEntity

  @ManyToOne(() => CustomerDeal, { fieldName: 'deal_id', nullable: true })
  deal?: CustomerDeal | null
}

export type CustomerInteractionMeetingEntryPoint = {
  type: 'video' | 'phone' | 'sip' | 'more'
  uri: string
  label?: string
  pin?: string
  regionCode?: string
}

export type CustomerInteractionMeetingDetails = {
  conferenceId?: string
  entryPoints?: CustomerInteractionMeetingEntryPoint[]
  notes?: string
}

@Entity({ tableName: 'customer_interactions' })
@Index({
  name: 'customer_interactions_entity_status_scheduled_idx',
  properties: ['entity', 'status', 'scheduledAt', 'createdAt'],
})
@Index({
  name: 'customer_interactions_org_tenant_status_idx',
  properties: ['organizationId', 'tenantId', 'status', 'scheduledAt'],
})
@Index({
  name: 'customer_interactions_type_idx',
  properties: ['tenantId', 'organizationId', 'interactionType'],
})
@Index({
  name: 'customer_interactions_external_msg_idx',
  expression:
    `create index "customer_interactions_external_msg_idx" on "customer_interactions" ("external_message_id") where "external_message_id" is not null`,
})
@Index({
  name: 'customer_interactions_email_dedupe_uq',
  expression:
    `create unique index "customer_interactions_email_dedupe_uq" on "customer_interactions" ("entity_id", "external_message_id") where "external_message_id" is not null and "deleted_at" is null`,
})
@Index({
  name: 'customer_interactions_email_visibility_idx',
  expression:
    `create index "customer_interactions_email_visibility_idx" on "customer_interactions" ("entity_id", "interaction_type", "visibility", "author_user_id") where "interaction_type" = 'email' and "deleted_at" is null`,
})
@Index({
  name: 'customer_interactions_email_channel_idx',
  expression:
    `create index "customer_interactions_email_channel_idx" on "customer_interactions" ("channel_id", "entity_id") where "interaction_type" = 'email' and "channel_id" is not null and "deleted_at" is null`,
})
@Index({
  name: 'customer_interactions_deal_idx',
  expression:
    `create index "customer_interactions_deal_idx" on "customer_interactions" ("tenant_id", "organization_id", "deal_id") where "deal_id" is not null and "deleted_at" is null`,
})
@Index({
  name: 'customer_interactions_entity_last_contact_idx',
  expression:
    `create index "customer_interactions_entity_last_contact_idx" on "customer_interactions" ("tenant_id", "organization_id", "entity_id", "occurred_at" desc) where "deleted_at" is null and "occurred_at" is not null and "status" in ('done', 'completed') and "interaction_type" in ('call', 'email', 'meeting')`,
})
@Index({
  name: 'customer_interactions_deal_last_contact_idx',
  expression:
    `create index "customer_interactions_deal_last_contact_idx" on "customer_interactions" ("tenant_id", "organization_id", "deal_id", "occurred_at" desc) where "deleted_at" is null and "occurred_at" is not null and "status" in ('done', 'completed') and "interaction_type" in ('call', 'email', 'meeting') and "deal_id" is not null`,
})
@Index({
  name: 'customer_interactions_linked_entities_gin_idx',
  expression:
    `create index "customer_interactions_linked_entities_gin_idx" on "customer_interactions" using gin ("linked_entities" jsonb_path_ops)`,
})
export class CustomerInteraction {
  [OptionalProps]?: 'status' | 'pinned' | 'createdAt' | 'updatedAt' | 'deletedAt' | 'timezone' | 'durationMinutes' | 'location' | 'meetingUrl' | 'meetingProvider' | 'meetingDetails' | 'allDay' | 'recurrenceRule' | 'recurrenceEnd' | 'participants' | 'reminderMinutes' | 'visibility' | 'linkedEntities' | 'guestPermissions' | 'externalMessageId' | 'channelProviderKey' | 'channelId'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'interaction_type', type: 'text' })
  interactionType!: string

  @Property({ name: 'title', type: 'text', nullable: true })
  title?: string | null

  @Property({ name: 'body', type: 'text', nullable: true })
  body?: string | null

  @Property({ name: 'body_format', type: 'text', nullable: true })
  bodyFormat?: InteractionBodyFormat | null

  /**
   * UUID pointing at `communication_channels.message_channel_link.id`.
   * Set only for rows where `interactionType === 'email'`.
   *
   * The cross-module link is declared in `data/extensions.ts` rather than as
   * a raw FK (root AGENTS.md: no direct ORM relationships between modules).
   */
  @Property({ name: 'external_message_id', type: 'uuid', nullable: true })
  externalMessageId?: string | null

  /**
   * Denormalized provider key from `MessageChannelLink.providerKey`. Common
   * values today: 'gmail', 'imap'. Stored as open text so future
   * providers (e.g. 'slack', 'whatsapp') can register without a schema change.
   */
  @Property({ name: 'channel_provider_key', type: 'text', nullable: true })
  channelProviderKey?: string | null

  /**
   * Denormalized `CommunicationChannel.id` this email arrived through.
   *
   * Required to answer "is this row's originating channel shared?" without a
   * three-join hop (`external_message_id` → `message_channel_links` →
   * `external_conversations` → `communication_channels`); `message_channel_links`
   * carries no channel id, so there is no shorter path.
   *
   * Deliberately NOT resolved from `author_user_id`: an owner with one shared and
   * one private mailbox has the same author on both, so an author-keyed rule would
   * expose the private mailbox too.
   *
   * NULL means "unknown channel", which every predicate treats as NOT shared —
   * fail closed. Backfilled once for pre-existing rows; rows whose chain cannot be
   * resolved stay NULL.
   *
   * The cross-module link is declared in `data/extensions.ts` rather than as a raw
   * FK (root AGENTS.md: no direct ORM relationships between modules).
   */
  @Property({ name: 'channel_id', type: 'uuid', nullable: true })
  channelId?: string | null

  @Property({ name: 'status', type: 'text', default: 'planned' })
  status: string = 'planned'

  @Property({ name: 'scheduled_at', type: Date, nullable: true })
  scheduledAt?: Date | null

  @Property({ name: 'occurred_at', type: Date, nullable: true })
  occurredAt?: Date | null

  @Property({ name: 'priority', type: 'int', nullable: true })
  priority?: number | null

  @Property({ name: 'author_user_id', type: 'uuid', nullable: true })
  authorUserId?: string | null

  @Property({ name: 'owner_user_id', type: 'uuid', nullable: true })
  ownerUserId?: string | null

  @Property({ name: 'appearance_icon', type: 'text', nullable: true })
  appearanceIcon?: string | null

  @Property({ name: 'appearance_color', type: 'text', nullable: true })
  appearanceColor?: string | null

  @Property({ name: 'source', type: 'text', nullable: true })
  source?: string | null

  @Property({ name: 'deal_id', type: 'uuid', nullable: true })
  dealId?: string | null

  @Property({ name: 'timezone', type: 'text', nullable: true })
  timezone?: string | null

  @Property({ name: 'duration_minutes', type: 'int', nullable: true })
  durationMinutes?: number | null

  @Property({ name: 'location', type: 'text', nullable: true })
  location?: string | null

  @Property({ name: 'meeting_url', type: 'text', nullable: true })
  meetingUrl?: string | null

  @Property({ name: 'meeting_provider', type: 'text', nullable: true })
  meetingProvider?: string | null

  @Property({ name: 'meeting_details', type: 'jsonb', nullable: true })
  meetingDetails?: CustomerInteractionMeetingDetails | null

  @Property({ name: 'all_day', type: 'boolean', nullable: true })
  allDay?: boolean | null

  @Property({ name: 'recurrence_rule', type: 'text', nullable: true })
  recurrenceRule?: string | null

  @Property({ name: 'recurrence_end', type: Date, nullable: true })
  recurrenceEnd?: Date | null

  @Property({ name: 'participants', type: 'jsonb', nullable: true })
  participants?: Array<{ userId?: string; name?: string; email?: string; status?: string; role?: string; rsvpStatus?: string }> | null

  @Property({ name: 'reminder_minutes', type: 'int', nullable: true })
  reminderMinutes?: number | null

  /**
   * Visibility flag, shared across interaction types but with a per-type
   * value space:
   *   - Email rows (interactionType='email'): 'private' | 'shared'.
   *     Filtered by `lib/visibilityFilter.ts` so private emails are only
   *     visible only to the channel-owner author (v1 strict owner-only; no admin bypass).
   *   - Activity rows (call/meeting/task): 'team' | 'public'. Surfaced via
   *     the ScheduleActivityDialog footer.
   * Stored as plain text to keep the column reusable for future visibility
   * vocabularies; the application enforces the per-type vocabulary at the
   * boundary (API routes, subscribers).
   */
  @Property({ name: 'visibility', type: 'text', nullable: true })
  visibility?: string | null

  @Property({ name: 'linked_entities', type: 'jsonb', nullable: true })
  linkedEntities?: Array<{ id: string; type: string; label: string }> | null

  @Property({ name: 'guest_permissions', type: 'jsonb', nullable: true })
  guestPermissions?: { canInviteOthers?: boolean; canModify?: boolean; canSeeList?: boolean } | null

  @Property({ name: 'pinned', type: 'boolean', default: false })
  pinned: boolean = false

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null

  @ManyToOne(() => CustomerEntity, { fieldName: 'entity_id', nullable: true, deleteRule: 'no action' })
  entity!: CustomerEntity | null
}

@Entity({ tableName: 'customer_comments' })
@Index({ name: 'customer_comments_entity_idx', properties: ['entity'] })
@Index({ name: 'customer_comments_entity_created_idx', properties: ['entity', 'createdAt'] })
export class CustomerComment {
  [OptionalProps]?: 'createdAt' | 'updatedAt' | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'body', type: 'text' })
  body!: string

  @Property({ name: 'author_user_id', type: 'uuid', nullable: true })
  authorUserId?: string | null

  @Property({ name: 'appearance_icon', type: 'text', nullable: true })
  appearanceIcon?: string | null

  @Property({ name: 'appearance_color', type: 'text', nullable: true })
  appearanceColor?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null

  @ManyToOne(() => CustomerEntity, { fieldName: 'entity_id' })
  entity!: CustomerEntity

  @ManyToOne(() => CustomerDeal, { fieldName: 'deal_id', nullable: true })
  deal?: CustomerDeal | null
}

@Entity({ tableName: 'customer_addresses' })
@Index({ name: 'customer_addresses_entity_idx', properties: ['entity'] })
@Index({
  name: 'customer_addresses_located_idx',
  expression:
    `create index "customer_addresses_located_idx" on "customer_addresses" ("tenant_id", "organization_id", "entity_id") where "latitude" is not null and "longitude" is not null`,
})
export class CustomerAddress {
  [OptionalProps]?: 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'name', type: 'text', nullable: true })
  name?: string | null

  /**
   * Contact details that belong to the address book entry, additive per
   * `.ai/specs/2026-08-10-address-contact-and-tax-fields.md` Phase 3: who to
   * call about a delivery to this address. No tax-id column here — the
   * customer entity stays master of that identifier.
   */
  @Property({ name: 'recipient_name', type: 'text', nullable: true })
  recipientName?: string | null

  @Property({ name: 'phone', type: 'text', nullable: true })
  phone?: string | null

  @Property({ name: 'purpose', type: 'text', nullable: true })
  purpose?: string | null

  @Property({ name: 'company_name', type: 'text', nullable: true })
  companyName?: string | null

  @Property({ name: 'address_line1', type: 'text' })
  addressLine1!: string

  @Property({ name: 'address_line2', type: 'text', nullable: true })
  addressLine2?: string | null

  @Property({ name: 'city', type: 'text', nullable: true })
  city?: string | null

  @Property({ name: 'region', type: 'text', nullable: true })
  region?: string | null

  @Property({ name: 'postal_code', type: 'text', nullable: true })
  postalCode?: string | null

  @Property({ name: 'country', type: 'text', nullable: true })
  country?: string | null

  @Property({ name: 'building_number', type: 'text', nullable: true })
  buildingNumber?: string | null

  @Property({ name: 'flat_number', type: 'text', nullable: true })
  flatNumber?: string | null

  @Property({ name: 'latitude', type: 'float', nullable: true })
  latitude?: number | null

  @Property({ name: 'longitude', type: 'float', nullable: true })
  longitude?: number | null

  @Property({ name: 'is_primary', type: 'boolean', default: false })
  isPrimary: boolean = false

  @Property({ name: 'custom_values', type: 'json', nullable: true, hidden: true })
  customValues?: Record<string, unknown> | string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @ManyToOne(() => CustomerEntity, { fieldName: 'entity_id' })
  entity!: CustomerEntity
}

export type CustomerContactPointKind = ContactPointKind
export type CustomerContactPointNormalizationState = 'valid' | 'legacy_unparsed'
export type CustomerContactPointDeliveryStatus = 'unknown' | 'deliverable' | 'bounced' | 'invalid'

@Entity({ tableName: 'customer_contact_points' })
@Index({
  name: 'customer_contact_points_entity_idx',
  expression:
    `create index "customer_contact_points_entity_idx" on "customer_contact_points" ("tenant_id", "organization_id", "entity_id", "kind") where "deleted_at" is null`,
})
@Index({
  name: 'customer_contact_points_primary_uniq',
  expression:
    `create unique index "customer_contact_points_primary_uniq" on "customer_contact_points" ("tenant_id", "organization_id", "entity_id", "kind") where "deleted_at" is null and "is_primary"`,
})
@Index({
  name: 'customer_contact_points_entity_all_idx',
  expression:
    `create index "customer_contact_points_entity_all_idx" on "customer_contact_points" ("entity_id", "kind", "deleted_at")`,
})
export class CustomerContactPoint {
  [OptionalProps]?: 'normalizationState' | 'isPrimary' | 'deliveryStatus' | 'createdAt' | 'updatedAt' | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @ManyToOne(() => CustomerEntity, { fieldName: 'entity_id', deleteRule: 'restrict', updateRule: 'cascade' })
  entity!: CustomerEntity

  @Property({ type: 'text' })
  kind!: CustomerContactPointKind

  @Property({ type: 'text', nullable: true })
  type?: string | null

  @Property({ type: 'text' })
  value!: string

  @Property({ name: 'normalized_value', type: 'text', nullable: true })
  normalizedValue: string | null = null

  @Property({ name: 'normalization_state', type: 'text', default: 'valid' })
  normalizationState: CustomerContactPointNormalizationState = 'valid'

  @Property({ name: 'is_primary', type: 'boolean', default: false })
  isPrimary: boolean = false

  @Property({ name: 'delivery_status', type: 'text', default: 'unknown' })
  deliveryStatus: CustomerContactPointDeliveryStatus = 'unknown'

  @Property({ name: 'delivery_status_at', type: Date, nullable: true })
  deliveryStatusAt?: Date | null

  @Property({ name: 'delivery_source', type: 'text', nullable: true })
  deliverySource?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

@Entity({ tableName: 'customer_settings' })
@Unique({ name: 'customer_settings_scope_unique', properties: ['organizationId', 'tenantId'] })
export class CustomerSettings {
  [OptionalProps]?: 'createdAt' | 'updatedAt' | 'addressFormat' | 'stuckThresholdDays' | 'dictionarySortModes'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'address_format', type: 'text', default: 'line_first' })
  addressFormat: CustomerAddressFormat = 'line_first'

  @Property({ name: 'stuck_threshold_days', type: 'int', default: 14 })
  stuckThresholdDays: number = 14

  @Property({ name: 'dictionary_sort_modes', type: 'jsonb', nullable: true })
  dictionarySortModes?: Record<string, DictionaryEntrySortMode> | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

@Entity({ tableName: 'customer_tags' })
@Index({ name: 'customer_tags_org_tenant_idx', properties: ['organizationId', 'tenantId'] })
@Unique({ name: 'customer_tags_org_slug_unique', properties: ['organizationId', 'tenantId', 'slug'] })
export class CustomerTag {
  [OptionalProps]?: 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ type: 'text' })
  slug!: string

  @Property({ type: 'text' })
  label!: string

  @Property({ name: 'color', type: 'text', nullable: true })
  color?: string | null

  @Property({ name: 'description', type: 'text', nullable: true })
  description?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @OneToMany(() => CustomerTagAssignment, (assignment) => assignment.tag)
  assignments = new Collection<CustomerTagAssignment>(this)
}

@Entity({ tableName: 'customer_tag_assignments' })
@Index({ name: 'customer_tag_assignments_entity_idx', properties: ['entity'] })
@Unique({ name: 'customer_tag_assignments_unique', properties: ['tag', 'entity'] })
export class CustomerTagAssignment {
  [OptionalProps]?: 'createdAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @ManyToOne(() => CustomerTag, { fieldName: 'tag_id' })
  tag!: CustomerTag

@ManyToOne(() => CustomerEntity, { fieldName: 'entity_id' })
  entity!: CustomerEntity
}

@Entity({ tableName: 'customer_dictionary_entries' })
@Index({ name: 'customer_dictionary_entries_scope_idx', properties: ['organizationId', 'tenantId', 'kind'] })
@Unique({ name: 'customer_dictionary_entries_unique', properties: ['organizationId', 'tenantId', 'kind', 'normalizedValue'] })
export class CustomerDictionaryEntry {
  [OptionalProps]?: 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ type: 'text' })
  kind!: string

  @Property({ type: 'text' })
  value!: string

  @Property({ name: 'normalized_value', type: 'text' })
  normalizedValue!: string

  @Property({ type: 'text' })
  label!: string

  @Property({ type: 'text', nullable: true })
  color?: string | null

  @Property({ type: 'text', nullable: true })
  icon?: string | null

  @Property({ name: 'activity_type_behavior', type: 'jsonb', nullable: true })
  activityTypeBehavior?: CalendarEventTypeBehavior | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

@Entity({ tableName: 'customer_pipelines' })
@Index({ name: 'customer_pipelines_org_tenant_idx', properties: ['organizationId', 'tenantId'] })
export class CustomerPipeline {
  [OptionalProps]?: 'isDefault' | 'stageProbabilitiesEnabled' | 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ type: 'text' })
  name!: string

  @Property({ name: 'is_default', type: 'boolean', default: false })
  isDefault: boolean = false

  @Property({ name: 'stage_probabilities_enabled', type: 'boolean', default: false })
  stageProbabilitiesEnabled: boolean = false

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

@Entity({ tableName: 'customer_pipeline_stages' })
@Index({ name: 'customer_pipeline_stages_pipeline_position_idx', properties: ['pipelineId', 'order'] })
@Index({ name: 'customer_pipeline_stages_org_tenant_idx', properties: ['organizationId', 'tenantId'] })
export class CustomerPipelineStage {
  [OptionalProps]?: 'order' | 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'pipeline_id', type: 'uuid' })
  pipelineId!: string

  @Property({ name: 'name', type: 'text' })
  label!: string

  @Property({ name: 'position', type: 'int', default: 0 })
  order: number = 0

  @Property({ name: 'default_probability', type: 'int', nullable: true })
  defaultProbability?: number | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

@Entity({ tableName: 'customer_todo_links' })
@Index({ name: 'customer_todo_links_entity_idx', properties: ['entity'] })
@Index({ name: 'customer_todo_links_entity_created_idx', properties: ['entity', 'createdAt'] })
@Unique({ name: 'customer_todo_links_unique', properties: ['entity', 'todoId', 'todoSource'] })
export class CustomerTodoLink {
  [OptionalProps]?: 'createdAt' | 'createdByUserId'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'todo_id', type: 'uuid' })
  todoId!: string

  @Property({ name: 'todo_source', type: 'text', default: 'customers:interaction' })
  todoSource: string = 'customers:interaction'

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'created_by_user_id', type: 'uuid', nullable: true })
  createdByUserId?: string | null

  @ManyToOne(() => CustomerEntity, { fieldName: 'entity_id' })
  entity!: CustomerEntity
}

@Entity({ tableName: 'customer_entity_roles' })
@Index({ name: 'customer_entity_roles_entity_idx', properties: ['entityType', 'entityId'] })
@Index({ name: 'customer_entity_roles_scope_idx', properties: ['organizationId', 'tenantId'] })
@Index({
  name: 'customer_entity_roles_active_unique',
  expression:
    'create unique index "customer_entity_roles_active_unique" on "customer_entity_roles" ("entity_type", "entity_id", "role_type") where "deleted_at" is null',
})
export class CustomerEntityRole {
  [OptionalProps]?: 'createdAt' | 'updatedAt' | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'entity_type', type: 'text' })
  entityType!: string

  @Property({ name: 'entity_id', type: 'uuid' })
  entityId!: string

  @Property({ name: 'user_id', type: 'uuid' })
  userId!: string

  @Property({ name: 'role_type', type: 'text' })
  roleType!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

@Entity({ tableName: 'customer_dictionary_kind_settings' })
@Index({ name: 'customer_dict_kind_settings_scope_idx', properties: ['organizationId', 'tenantId'] })
@Unique({ name: 'customer_dict_kind_settings_unique', properties: ['organizationId', 'tenantId', 'kind'] })
export class CustomerDictionaryKindSetting {
  [OptionalProps]?: 'selectionMode' | 'visibleInTags' | 'sortOrder' | 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ type: 'text' })
  kind!: string

  @Property({ name: 'selection_mode', type: 'text', default: 'single' })
  selectionMode: string = 'single'

  @Property({ name: 'visible_in_tags', type: 'boolean', default: true })
  visibleInTags: boolean = true

  @Property({ name: 'sort_order', type: 'int', default: 0 })
  sortOrder: number = 0

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

@Entity({ tableName: 'customer_labels' })
@Index({ name: 'customer_labels_scope_idx', properties: ['organizationId', 'tenantId', 'userId'] })
@Unique({ name: 'customer_labels_unique', properties: ['userId', 'tenantId', 'organizationId', 'slug'] })
export class CustomerLabel {
  [OptionalProps]?: 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'user_id', type: 'uuid' })
  userId!: string

  @Property({ type: 'text' })
  slug!: string

  @Property({ type: 'text' })
  label!: string

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

@Entity({ tableName: 'customer_label_assignments' })
@Index({ name: 'customer_label_assignments_entity_idx', properties: ['entity'] })
@Unique({ name: 'customer_label_assignments_unique', properties: ['label', 'entity'] })
export class CustomerLabelAssignment {
  [OptionalProps]?: 'createdAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'user_id', type: 'uuid' })
  userId!: string

  @ManyToOne(() => CustomerLabel, { fieldName: 'label_id' })
  label!: CustomerLabel

  @ManyToOne(() => CustomerEntity, { fieldName: 'entity_id' })
  entity!: CustomerEntity

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()
}

@Entity({ tableName: 'customer_company_billing' })
@Index({ name: 'customer_company_billing_scope_idx', properties: ['organizationId', 'tenantId'] })
@Unique({ name: 'customer_company_billing_entity_unique', properties: ['entity'] })
export class CustomerCompanyBilling {
  [OptionalProps]?: 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @ManyToOne(() => CustomerEntity, { fieldName: 'entity_id' })
  entity!: CustomerEntity

  @Property({ name: 'bank_name', type: 'text', nullable: true })
  bankName?: string | null

  @Property({ name: 'bank_account_masked', type: 'text', nullable: true })
  bankAccountMasked?: string | null

  @Property({ name: 'payment_terms', type: 'text', nullable: true })
  paymentTerms?: string | null

  @Property({ name: 'preferred_currency', type: 'text', nullable: true })
  preferredCurrency?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

@Entity({ tableName: 'customer_person_company_roles' })
@Index({ name: 'customer_pcr_scope_idx', properties: ['organizationId', 'tenantId'] })
@Index({ name: 'customer_pcr_person_company_idx', properties: ['personEntity', 'companyEntity'] })
@Unique({ name: 'customer_pcr_unique', properties: ['personEntity', 'companyEntity', 'roleValue'] })
export class CustomerPersonCompanyRole {
  [OptionalProps]?: 'createdAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @ManyToOne(() => CustomerEntity, { fieldName: 'person_entity_id' })
  personEntity!: CustomerEntity

  @ManyToOne(() => CustomerEntity, { fieldName: 'company_entity_id' })
  companyEntity!: CustomerEntity

  @Property({ name: 'role_value', type: 'text' })
  roleValue!: string

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()
}

/**
 * One owner-granted share of an email conversation: "mailbox owner
 * `ownerUserId` has shared their email history with Person `personEntity` with
 * the team."
 *
 * The row is a READ GRANT, not a state change. Nothing in
 * `customer_interactions` is rewritten when a conversation is shared, so:
 *   - sharing is retroactive (existing private rows become readable),
 *   - un-sharing is instant and lossless (delete the row; per-message
 *     `visibility` decisions the owner made by hand are untouched),
 *   - the query index cannot go stale, because no indexed row is written.
 *
 * `lib/visibilityFilter.ts` widens its predicate with an arm matching
 * `(entity_id, author_user_id)` against live rows of this table. Both columns are
 * already covered by `customer_interactions_email_visibility_idx`, which is why
 * the share is keyed on the OWNER rather than on a channel: it needs no
 * denormalised `channel_id` and no extra join.
 *
 * Owner-only by construction: the write route derives `ownerUserId` from the
 * authenticated caller and accepts no field naming another owner, so there is no
 * escalation path to guard. `sharedByUserId` is recorded separately so a future
 * delegated-sharing capability is additive rather than a column-meaning change.
 */
@Entity({ tableName: 'customer_email_conversation_shares' })
@Index({
  name: 'customer_email_conv_shares_lookup_idx',
  expression:
    `create index "customer_email_conv_shares_lookup_idx" on "customer_email_conversation_shares" ("tenant_id", "organization_id", "person_entity_id") where "deleted_at" is null`,
})
@Index({
  name: 'customer_email_conv_shares_owner_idx',
  expression:
    `create index "customer_email_conv_shares_owner_idx" on "customer_email_conversation_shares" ("tenant_id", "owner_user_id") where "deleted_at" is null`,
})
@Index({
  name: 'customer_email_conv_shares_uq',
  expression:
    `create unique index "customer_email_conv_shares_uq" on "customer_email_conversation_shares" ("tenant_id", "person_entity_id", "owner_user_id") where "deleted_at" is null`,
})
export class CustomerEmailConversationShare {
  [OptionalProps]?: 'createdAt' | 'updatedAt' | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  /** The Person whose conversation is shared (`customer_entities`, kind='person'). */
  @ManyToOne(() => CustomerEntity, { fieldName: 'person_entity_id' })
  personEntity!: CustomerEntity

  /**
   * The mailbox owner whose email becomes readable. Matches
   * `customer_interactions.author_user_id` on the rows this grant unlocks.
   */
  @Property({ name: 'owner_user_id', type: 'uuid' })
  ownerUserId!: string

  /** Actor who created the share, for audit. Equals `ownerUserId` today. */
  @Property({ name: 'shared_by_user_id', type: 'uuid' })
  sharedByUserId!: string

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  /** Required for OSS optimistic locking (default ON) on the share toggle. */
  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date(), nullable: true })
  updatedAt?: Date | null

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

export type CustomerEmailThreadSentiment = 'positive' | 'neutral' | 'negative'

@Entity({ tableName: 'customer_email_thread_summaries' })
@Unique({
  name: 'customer_email_thread_summaries_key_uq',
  properties: ['tenantId', 'organizationId', 'entityId', 'threadKey', 'messageSetDigest', 'locale'],
})
@Check({
  name: 'customer_email_thread_summaries_sentiment_chk',
  expression: `"sentiment" in ('positive', 'neutral', 'negative')`,
})
export class CustomerEmailThreadSummary {
  [OptionalProps]?: 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  /** The CRM record whose thread view this summarises. Plain id, deliberately no FK: cleanup is explicit. */
  @Property({ name: 'entity_id', type: 'uuid' })
  entityId!: string

  @Property({ name: 'thread_key', type: 'text' })
  threadKey!: string

  /** SHA-256 over the prompt version and the viewer-readable message window; the cache key. */
  @Property({ name: 'message_set_digest', type: 'text' })
  messageSetDigest!: string

  @Property({ name: 'locale', type: 'text' })
  locale!: string

  @Property({ name: 'summary', type: 'text' })
  summary!: string

  @Property({ name: 'sentiment', type: 'text' })
  sentiment!: CustomerEmailThreadSentiment

  @Property({ name: 'message_count', type: 'integer' })
  messageCount!: number

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

/** One row per tenant; bumped by GDPR erasure so a summary generated across an erasure is never stored. */
@Entity({ tableName: 'customer_email_thread_summary_epochs' })
@Unique({ name: 'customer_email_thread_summary_epochs_tenant_uq', properties: ['tenantId'] })
export class CustomerEmailThreadSummaryEpoch {
  [OptionalProps]?: 'epoch' | 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'epoch', type: 'integer', default: 0 })
  epoch: number = 0

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}
