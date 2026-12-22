import { OptionalProps } from '@mikro-orm/core'
import { Entity, Index, PrimaryKey, Property } from '@mikro-orm/decorators/legacy'

export type LegalDocumentStatus = 'draft' | 'published'

export type LegalDocumentLocaleContent = {
  title: string
  markdown: string
}

export type LegalDocumentLocalesMap = Record<string, LegalDocumentLocaleContent>

@Entity({ tableName: 'legal_documents' })
@Index({
  name: 'legal_documents_tenant_kind_version_unique',
  expression:
    'create unique index "legal_documents_tenant_kind_version_unique" on "legal_documents" ("tenant_id", "kind", "version") where "tenant_id" is not null and "deleted_at" is null',
})
@Index({
  name: 'legal_documents_instance_kind_version_unique',
  expression:
    'create unique index "legal_documents_instance_kind_version_unique" on "legal_documents" ("kind", "version") where "tenant_id" is null and "deleted_at" is null',
})
@Index({
  name: 'legal_documents_scope_kind_status_effective_idx',
  properties: ['tenantId', 'kind', 'status', 'effectiveAt'],
})
export class LegalDocument {
  [OptionalProps]?: 'status' | 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId?: string | null

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'kind', type: 'text' })
  kind!: string

  @Property({ name: 'version', type: 'integer' })
  version!: number

  @Property({ name: 'status', type: 'text', default: 'draft' })
  status: LegalDocumentStatus = 'draft'

  @Property({ name: 'locales', type: 'jsonb' })
  locales!: LegalDocumentLocalesMap

  @Property({ name: 'published_locales', type: 'jsonb', nullable: true })
  publishedLocales?: LegalDocumentLocalesMap | null

  @Property({ name: 'content_hash', type: 'text', nullable: true })
  contentHash?: string | null

  @Property({ name: 'effective_at', type: Date, nullable: true })
  effectiveAt?: Date | null

  @Property({ name: 'published_at', type: Date, nullable: true })
  publishedAt?: Date | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

@Entity({ tableName: 'legal_document_domains' })
@Index({
  name: 'legal_document_domains_hostname_unique',
  expression:
    'create unique index "legal_document_domains_hostname_unique" on "legal_document_domains" ("hostname") where "deleted_at" is null',
})
@Index({
  name: 'legal_document_domains_tenant_idx',
  properties: ['tenantId'],
})
export class LegalDocumentDomain {
  [OptionalProps]?: 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'hostname', type: 'text' })
  hostname!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}
