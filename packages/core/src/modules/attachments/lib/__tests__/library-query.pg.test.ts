/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { MikroORM, PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import {
  BOOTSTRAP_REGISTRATIONS_FAILED_KEY,
  markBootstrapRegistrationsFailed,
} from '@open-mercato/shared/lib/bootstrap/bootstrapRegistrations'
import { CustomEntity } from '../../../entities/data/entities'
import { Attachment, AttachmentPartition } from '../../data/entities'
import { resolveLibraryExcludedEntities } from '../access-protection'
import { scanAuthorizedAttachments } from '../access-query'
import { registerAttachmentAccessResolvers } from '../access-registry'
import { createAttachmentAccessContext } from '../access-runner'
import {
  listAuthorizedLibraryAttachments,
  type LibrarySortColumn,
  type LibrarySortDir,
} from '../library-query'
import { attachmentPartitionVisibility } from '../partitionScope'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ t: (key: string) => key }),
  getModules: () => [],
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

type SeedRow = {
  id?: string
  entityId: string
  recordId?: string
  tenantId?: string | null
  organizationId?: string | null
  partitionCode?: string
  fileName: string
  fileSize?: number
  storageMetadata?: unknown
  createdAt?: Date
}

describeWithPostgres('attachment library fast path vs scan parity against PostgreSQL', () => {
  jest.setTimeout(120_000)

  let postgres: StartedTestContainer | undefined
  let client: Client
  let orm: MikroORM

  const tenantId = randomUUID()
  const otherTenantId = randomUUID()
  const orgId = randomUUID()
  const otherOrgId = randomUUID()
  const userId = randomUUID()

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({
        POSTGRES_DB: 'attachments_library_pg_test',
        POSTGRES_USER: 'attachments_library_pg_test',
        POSTGRES_PASSWORD: 'attachments_library_pg_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()

    const host = postgres.getHost()
    const port = postgres.getMappedPort(5432)
    client = new Client({
      host,
      port,
      database: 'attachments_library_pg_test',
      user: 'attachments_library_pg_test',
      password: 'attachments_library_pg_test',
    })
    await client.connect()
    await client.query(`
      CREATE TABLE "attachment_partitions" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "code" text NOT NULL,
        "title" text NOT NULL,
        "description" text NULL,
        "storage_driver" text NOT NULL DEFAULT 'local',
        "config_json" json NULL,
        "access_resolver_requirements" jsonb NULL,
        "library_excluded_entities" jsonb NULL,
        "is_public" boolean NOT NULL DEFAULT false,
        "requires_ocr" boolean NOT NULL DEFAULT false,
        "ocr_model" text NULL,
        "extract_document_structure" boolean NOT NULL DEFAULT false,
        "index_document_sections" boolean NOT NULL DEFAULT false,
        "organization_id" uuid NULL,
        "tenant_id" uuid NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE "attachments" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "entity_id" text NOT NULL,
        "record_id" text NOT NULL,
        "organization_id" uuid NULL,
        "tenant_id" uuid NULL,
        "partition_code" text NOT NULL,
        "file_name" text NOT NULL,
        "mime_type" text NOT NULL,
        "file_size" int NOT NULL,
        "storage_driver" text NOT NULL DEFAULT 'local',
        "storage_path" text NOT NULL,
        "storage_metadata" jsonb NULL,
        "url" text NOT NULL,
        "content" text NULL,
        "created_at" timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE "custom_entities" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "entity_id" text NOT NULL,
        "label" text NOT NULL,
        "description" text NULL,
        "label_field" text NULL,
        "default_editor" text NULL,
        "show_in_sidebar" boolean NOT NULL DEFAULT false,
        "access_restricted" boolean NOT NULL DEFAULT false,
        "privacy_policy_json" jsonb NULL,
        "organization_id" uuid NULL,
        "tenant_id" uuid NULL,
        "is_active" boolean NOT NULL DEFAULT true,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        "deleted_at" timestamptz NULL
      );
    `)

    orm = await MikroORM.init({
      driver: PostgreSqlDriver,
      host,
      port,
      dbName: 'attachments_library_pg_test',
      user: 'attachments_library_pg_test',
      password: 'attachments_library_pg_test',
      entities: [Attachment, AttachmentPartition, CustomEntity],
    })
  }, 120_000)

  afterAll(async () => {
    registerAttachmentAccessResolvers([])
    await orm?.close(true)
    await client?.end()
    await postgres?.stop()
  })

  beforeEach(async () => {
    registerAttachmentAccessResolvers([])
    delete (globalThis as Record<string, unknown>)[BOOTSTRAP_REGISTRATIONS_FAILED_KEY]
    await client.query('TRUNCATE attachments, attachment_partitions, custom_entities')
  })

  async function insertPartition(entry: {
    code: string
    title?: string
    isPublic?: boolean
    tenantId?: string | null
    organizationId?: string | null
    accessResolverRequirements?: unknown
    libraryExcludedEntities?: unknown
  }) {
    await client.query(
      `INSERT INTO attachment_partitions (code, title, is_public, tenant_id, organization_id, access_resolver_requirements, library_excluded_entities)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)`,
      [
        entry.code,
        entry.title ?? entry.code,
        entry.isPublic ?? false,
        entry.tenantId ?? null,
        entry.organizationId ?? null,
        entry.accessResolverRequirements === undefined ? null : JSON.stringify(entry.accessResolverRequirements),
        entry.libraryExcludedEntities === undefined ? null : JSON.stringify(entry.libraryExcludedEntities),
      ],
    )
  }

  async function insertRow(row: SeedRow): Promise<string> {
    const id = row.id ?? randomUUID()
    await client.query(
      `INSERT INTO attachments (id, entity_id, record_id, tenant_id, organization_id, partition_code, file_name, mime_type, file_size, storage_driver, storage_path, storage_metadata, url, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'application/pdf', $8, 'local', $9, $10::jsonb, $11, $12)`,
      [
        id,
        row.entityId,
        row.recordId ?? randomUUID(),
        row.tenantId === undefined ? tenantId : row.tenantId,
        row.organizationId === undefined ? orgId : row.organizationId,
        row.partitionCode ?? 'privateAttachments',
        row.fileName,
        row.fileSize ?? 1024,
        `path/${id}.pdf`,
        row.storageMetadata === undefined ? null : JSON.stringify(row.storageMetadata),
        `/api/attachments/file/${id}`,
        row.createdAt ?? new Date('2026-12-01T00:00:00Z'),
      ],
    )
    return id
  }

  function makeContainer(em: EntityManager, options: {
    features?: string[]
    isSuperAdmin?: boolean
    organizations?: string[] | null
    loadAclImpl?: () => Promise<{ isSuperAdmin: boolean; organizations: string[] | null }>
    salesParentFeature?: string | null
  } = {}): AwilixContainer {
    const features = options.features ?? ['attachments.view', 'catalog.products.view', 'documents.view']
    const rbacService = {
      loadAcl: options.loadAclImpl ?? (async () => ({
        isSuperAdmin: options.isSuperAdmin ?? false,
        organizations: options.organizations === undefined ? [orgId] : options.organizations,
      })),
      getEffectiveFeatures: async () => features,
    }
    const salesParentReader = Object.assign(
      async () => options.salesParentFeature ?? null,
      {
        readBatch: async (_em: unknown, _scope: unknown, ids: string[]) => {
          const map = new Map<string, string>()
          if (options.salesParentFeature) {
            for (const id of ids) map.set(id.toLowerCase(), options.salesParentFeature)
          }
          return map
        },
      },
    )
    return {
      resolve(key: string) {
        if (key === 'em') return em
        if (key === 'rbacService') return rbacService
        if (key === 'attachmentParentFeature.sales') return salesParentReader
        throw new Error(`Unregistered ${key}`)
      },
    } as unknown as AwilixContainer
  }

  async function runScanReference(
    em: EntityManager,
    container: AwilixContainer,
    options: {
      scope?: { tenantId: string; organizationId: string | null }
      isSuperAdmin?: boolean
      search?: string
      partition?: string
      tags?: string[]
      offset?: number
      limit?: number
      sortColumn?: LibrarySortColumn
      sortDir?: LibrarySortDir
    } = {},
  ) {
    const activeScope = options.scope ?? { tenantId, organizationId: orgId }
    const auth = { sub: userId, tenantId: activeScope.tenantId, orgId: activeScope.organizationId, isSuperAdmin: options.isSuperAdmin }
    const partitions = await em.find(AttachmentPartition, attachmentPartitionVisibility(activeScope, !activeScope.organizationId), { orderBy: { title: 'asc' } })
    const excludedEntityIds = resolveLibraryExcludedEntities(partitions)
    const baseFilter: Record<string, unknown> = { tenantId: activeScope.tenantId }
    if (activeScope.organizationId) baseFilter.organizationId = activeScope.organizationId
    if (excludedEntityIds.length > 0) baseFilter.entityId = { $nin: excludedEntityIds }
    const qb = em.createQueryBuilder(Attachment, 'a').where(baseFilter)
    if (options.search?.trim()) qb.andWhere({ fileName: { $ilike: `%${options.search.trim().replace(/[%_\\]/g, '\\$&')}%` } })
    if (options.partition?.trim()) qb.andWhere({ partitionCode: options.partition.trim() })
    if (options.tags && options.tags.length > 0) {
      qb.andWhere(`coalesce(a.storage_metadata->'tags', '[]'::jsonb) @> ?::jsonb`, [JSON.stringify(options.tags)])
    }
    qb.orderBy({ [options.sortColumn ?? 'a.created_at']: options.sortDir ?? 'desc', 'a.id': 'asc' })

    const context = createAttachmentAccessContext(container)
    const scanned = await scanAuthorizedAttachments({
      auth,
      context,
      partitions,
      offset: options.offset ?? 0,
      limit: options.limit ?? 25,
      loadBatch: (offset, limit) => qb.clone().limit(limit).offset(offset).getResultList(),
    })
    const facetQuery = em.createQueryBuilder(Attachment, 'a').where(baseFilter).orderBy({ 'a.id': 'asc' })
    const facets = await scanAuthorizedAttachments({
      auth,
      context,
      partitions,
      limit: 0,
      collectTags: true,
      loadBatch: (offset, limit) => facetQuery.clone().limit(limit).offset(offset).getResultList(),
    })
    return {
      ids: scanned.records.map((record) => record.id),
      total: scanned.total,
      tags: facets.tags,
    }
  }

  async function runLibraryQuery(
    em: EntityManager,
    container: AwilixContainer,
    options: {
      scope?: { tenantId: string; organizationId: string | null }
      isSuperAdmin?: boolean
      search?: string
      partition?: string
      tags?: string[]
      offset?: number
      limit?: number
      sortColumn?: LibrarySortColumn
      sortDir?: LibrarySortDir
      deadline?: number
    } = {},
  ) {
    const activeScope = options.scope ?? { tenantId, organizationId: orgId }
    const auth = { sub: userId, tenantId: activeScope.tenantId, orgId: activeScope.organizationId, isSuperAdmin: options.isSuperAdmin }
    const partitions = await em.find(AttachmentPartition, attachmentPartitionVisibility(activeScope, !activeScope.organizationId), { orderBy: { title: 'asc' } })
    const excludedEntityIds = resolveLibraryExcludedEntities(partitions)
    const result = await listAuthorizedLibraryAttachments({
      em,
      container,
      auth,
      scope: activeScope,
      partitions,
      excludedEntityIds,
      filters: {
        search: options.search,
        partition: options.partition,
        tags: options.tags ?? [],
      },
      pagination: { offset: options.offset ?? 0, limit: options.limit ?? 25 },
      sort: { column: options.sortColumn ?? 'a.created_at', dir: options.sortDir ?? 'desc' },
      context: createAttachmentAccessContext(container),
      deadline: options.deadline,
    })
    return {
      ids: result.records.map((record) => record.id),
      total: result.total,
      tags: result.tags,
      executionPath: result.executionPath,
    }
  }

  it('achieves exact fast-path vs scan parity across sorting, pagination, filters, edge-case tags, and parent-entity ACL denials', async () => {
    await insertPartition({ code: 'privateAttachments', isPublic: false })
    await insertPartition({ code: 'productsMedia', isPublic: true })

    await insertRow({
      entityId: 'attachments:library',
      fileName: '100%_report_alpha.pdf',
      fileSize: 300,
      storageMetadata: { tags: ['  Zebra  ', 'apple', 123, true, null, ''] },
      createdAt: new Date('2026-12-03T00:00:00Z'),
    })
    await insertRow({
      entityId: 'catalog:catalog_product',
      partitionCode: 'productsMedia',
      fileName: 'catalog_item.pdf',
      fileSize: 100,
      storageMetadata: { tags: 'gamma, beta,  gamma ' },
      createdAt: new Date('2026-12-02T00:00:00Z'),
    })
    await insertRow({
      entityId: 'attachments:library',
      fileName: 'plain_legacy_meta.pdf',
      fileSize: 200,
      storageMetadata: 'legacy-non-object',
      createdAt: new Date('2026-12-01T00:00:00Z'),
    })
    // Denied by parent-entity ACL (caller lacks sales.invoices.manage) + unregistered entity
    await insertRow({
      entityId: 'sales:sales_invoice',
      fileName: 'invoice_secret.pdf',
      storageMetadata: { tags: ['invoice-secret-tag'] },
    })
    await insertRow({
      entityId: 'unregistered_mod:hidden',
      fileName: 'unregistered_secret.pdf',
      storageMetadata: { tags: ['unregistered-secret-tag'] },
    })
    // Wrong-scope rows & unconfigured partition row must never enter totals, pages, or facets
    await insertRow({ entityId: 'attachments:library', tenantId: otherTenantId, organizationId: otherOrgId, fileName: 'other_tenant.pdf', storageMetadata: { tags: ['foreign-tenant-tag'] } })
    await insertRow({ entityId: 'attachments:library', tenantId, organizationId: otherOrgId, fileName: 'other_org.pdf', storageMetadata: { tags: ['foreign-org-tag'] } })
    await insertRow({ entityId: 'attachments:library', tenantId, organizationId: null, fileName: 'partial_null.pdf', storageMetadata: { tags: ['partial-null-tag'] } })
    await insertRow({ entityId: 'attachments:library', partitionCode: 'deletedPartition', fileName: 'orphan_partition.pdf', storageMetadata: { tags: ['orphan-tag'] } })

    const cases = [
      { sortColumn: 'a.created_at' as const, sortDir: 'desc' as const, offset: 0, limit: 2 },
      { sortColumn: 'a.created_at' as const, sortDir: 'desc' as const, offset: 2, limit: 2 },
      { sortColumn: 'a.file_name' as const, sortDir: 'asc' as const, offset: 0, limit: 10 },
      { sortColumn: 'a.file_size' as const, sortDir: 'asc' as const, offset: 0, limit: 10 },
      { search: '100%_' },
      { partition: 'productsMedia' },
      { tags: ['apple'] },
      { tags: ['Zebra'] },
    ]

    for (const queryCase of cases) {
      const fast = await runLibraryQuery(orm.em.fork({ clear: true }), makeContainer(orm.em.fork({ clear: true })), queryCase)
      const ref = await runScanReference(orm.em.fork({ clear: true }), makeContainer(orm.em.fork({ clear: true })), queryCase)
      expect(fast.ids).toEqual(ref.ids)
      expect(fast.total).toBe(ref.total)
      expect(fast.tags).toEqual(ref.tags)
      expect(fast.executionPath.page).toBe('fast_path')
      expect(fast.tags).toEqual(['Zebra', 'apple', 'beta', 'gamma'])
      if (queryCase.tags?.[0] === 'apple') {
        expect(fast.total).toBe(1)
        expect(fast.ids).toHaveLength(1)
      }
    }

    // Defensive pagination and empty-tag normalization: never throw PG 42804 / 22003
    const fractional = await runLibraryQuery(
      orm.em.fork({ clear: true }),
      makeContainer(orm.em.fork({ clear: true })),
      { offset: 1.5, limit: 2.5, tags: ['   ', ''] },
    )
    expect(fractional.executionPath).toEqual({ page: 'fast_path', facets: 'reused' })
    expect(fractional.total).toBe(3)
    expect(fractional.ids).toHaveLength(2)

    const overflow = await runLibraryQuery(
      orm.em.fork({ clear: true }),
      makeContainer(orm.em.fork({ clear: true })),
      { offset: Number.POSITIVE_INFINITY, limit: 25 },
    )
    expect(overflow.executionPath).toEqual({ page: 'fast_path', facets: 'reused' })
    expect(overflow.total).toBe(3)
    expect(overflow.ids).toEqual([])
    expect(overflow.tags).toEqual(['Zebra', 'apple', 'beta', 'gamma'])
  })

  it('uses conditional SQL fast path when declarations exist but zero candidates match, and falls back to live scan on primary or assignment matches', async () => {
    await insertPartition({
      code: 'privateAttachments',
      accessResolverRequirements: [{ resolverId: 'documents.document-attachments', targetEntity: 'documents:document' }],
    })
    await insertPartition({ code: 'productsMedia', isPublic: true })

    const resolveDoc = jest.fn(async (input: { targets: ReadonlyArray<{ entityId: string; recordId: string }> }) => (
      input.targets.every((target) => target.entityId !== 'documents:document' || target.recordId === 'visible-doc')
        ? { ok: true as const }
        : { ok: false as const, status: 404 as const, reason: 'not_found' }
    ))
    registerAttachmentAccessResolvers([{
      moduleId: 'documents',
      resolvers: [{
        id: 'documents.document-attachments',
        targetPartition: '*',
        targetEntity: 'documents:document',
        resolve: resolveDoc,
      }],
      protectedTargets: [{
        resolverId: 'documents.document-attachments',
        targetPartition: '*',
        targetEntity: 'documents:document',
      }],
    }])

    const libId = await insertRow({
      entityId: 'attachments:library',
      fileName: 'unprotected.pdf',
      storageMetadata: { tags: ['lib-tag'] },
    })

    // Zero protected candidates -> conditional fast path proves safety without invoking resolver
    const fastOnly = await runLibraryQuery(orm.em.fork({ clear: true }), makeContainer(orm.em.fork({ clear: true })))
    expect(fastOnly.executionPath).toEqual({ page: 'fast_path', facets: 'reused' })
    expect(fastOnly.ids).toEqual([libId])
    expect(fastOnly.total).toBe(1)
    expect(fastOnly.tags).toEqual(['lib-tag'])
    expect(resolveDoc).not.toHaveBeenCalled()

    // Add a legacy single-object whitespace-padded protected assignment on an unprotected primary owner
    await insertRow({
      entityId: 'attachments:library',
      fileName: 'assigned-denied-doc.pdf',
      storageMetadata: {
        tags: ['secret-assigned-tag'],
        assignments: { type: '  documents:document  ', id: 'denied-doc' },
      },
    })
    // Add an array assignment with malformed empty recordId (must still trigger scan and be denied)
    await insertRow({
      entityId: 'attachments:library',
      fileName: 'malformed-assigned-doc.pdf',
      storageMetadata: {
        tags: ['secret-malformed-tag'],
        assignments: [null, { type: 'documents:document', id: '' }],
      },
    })
    // Add a visible Documents row
    const visibleDocAttId = await insertRow({
      entityId: 'documents:document',
      recordId: 'visible-doc',
      fileName: 'visible-doc.pdf',
      storageMetadata: { tags: ['visible-doc-tag'] },
    })

    const mixed = await runLibraryQuery(orm.em.fork({ clear: true }), makeContainer(orm.em.fork({ clear: true })))
    const ref = await runScanReference(orm.em.fork({ clear: true }), makeContainer(orm.em.fork({ clear: true })))
    expect(mixed.executionPath).toEqual({ page: 'scan', facets: 'reused' })
    expect(mixed.ids).toEqual(ref.ids)
    expect(mixed.ids.sort()).toEqual([libId, visibleDocAttId].sort())
    expect(mixed.total).toBe(2)
    expect(mixed.tags).toEqual(['lib-tag', 'visible-doc-tag'])
    expect(resolveDoc).toHaveBeenCalled()

    // Filtering to productsMedia (zero protected rows there) still uses fast_path for page while facets scan!
    const prodId = await insertRow({
      entityId: 'catalog:catalog_product',
      partitionCode: 'productsMedia',
      fileName: 'sku.pdf',
      storageMetadata: { tags: ['sku-tag'] },
    })
    const filtered = await runLibraryQuery(
      orm.em.fork({ clear: true }),
      makeContainer(orm.em.fork({ clear: true })),
      { partition: 'productsMedia' },
    )
    const filteredRef = await runScanReference(
      orm.em.fork({ clear: true }),
      makeContainer(orm.em.fork({ clear: true })),
      { partition: 'productsMedia' },
    )
    expect(filtered.executionPath).toEqual({ page: 'fast_path', facets: 'scan' })
    expect(filtered.ids).toEqual([prodId])
    expect(filtered.total).toBe(1)
    expect(filtered.tags).toEqual(filteredRef.tags)
    expect(filtered.tags).toEqual(['lib-tag', 'sku-tag', 'visible-doc-tag'])
  })

  it('denies protected rows when their required provider is disabled while retaining unrelated owners', async () => {
    await insertPartition({
      code: 'privateAttachments',
      accessResolverRequirements: [{ resolverId: 'documents.document-attachments', targetEntity: 'documents:document' }],
    })
    // Provider disabled: registry is empty!
    registerAttachmentAccessResolvers([])

    const libId = await insertRow({
      entityId: 'attachments:library',
      fileName: 'still-visible.pdf',
      storageMetadata: { tags: ['safe-tag'] },
    })
    await insertRow({
      entityId: 'documents:document',
      recordId: 'doc-1',
      fileName: 'disabled-provider-doc.pdf',
      storageMetadata: { tags: ['hidden-doc-tag'] },
    })

    const result = await runLibraryQuery(orm.em.fork({ clear: true }), makeContainer(orm.em.fork({ clear: true })))
    const ref = await runScanReference(orm.em.fork({ clear: true }), makeContainer(orm.em.fork({ clear: true })))
    expect(result.executionPath.page).toBe('scan')
    expect(result.ids).toEqual([libId])
    expect(result.total).toBe(1)
    expect(result.tags).toEqual(['safe-tag'])
    expect(result).toMatchObject(ref)
  })

  it('fails closed on revoked organization scope, polymorphic parent entities, malformed requirements, and invalid registry', async () => {
    await insertPartition({ code: 'privateAttachments' })
    await insertRow({ entityId: 'attachments:library', fileName: 'a.pdf', storageMetadata: { tags: ['t1'] } })

    // 1. Live RBAC revoked org-1
    const revoked = await runLibraryQuery(
      orm.em.fork({ clear: true }),
      makeContainer(orm.em.fork({ clear: true }), { organizations: [otherOrgId] }),
    )
    expect(revoked.ids).toEqual([])
    expect(revoked.total).toBe(0)
    expect(revoked.tags).toEqual([])

    // 2. Polymorphic parent entity (sales:sales_note) falls back to live scan for non-superadmin
    const noteRecordId = randomUUID()
    const noteAttId = await insertRow({
      entityId: 'sales:sales_note',
      recordId: noteRecordId,
      fileName: 'order-note.pdf',
      storageMetadata: { tags: ['order-note-tag'] },
    })
    const polyDenied = await runLibraryQuery(
      orm.em.fork({ clear: true }),
      makeContainer(orm.em.fork({ clear: true }), {
        features: ['attachments.view', 'sales.quotes.view'],
        salesParentFeature: 'sales.orders.view',
      }),
    )
    expect(polyDenied.executionPath.page).toBe('scan')
    expect(polyDenied.ids).not.toContain(noteAttId)
    expect(polyDenied.tags).not.toContain('order-note-tag')

    const polyAllowed = await runLibraryQuery(
      orm.em.fork({ clear: true }),
      makeContainer(orm.em.fork({ clear: true }), {
        features: ['attachments.view', 'sales.orders.view'],
        salesParentFeature: 'sales.orders.view',
      }),
    )
    expect(polyAllowed.executionPath.page).toBe('scan')
    expect(polyAllowed.ids).toContain(noteAttId)
    expect(polyAllowed.tags).toContain('order-note-tag')

    // 3. Invalid registry fails closed
    markBootstrapRegistrationsFailed()
    const invalidReg = await runLibraryQuery(orm.em.fork({ clear: true }), makeContainer(orm.em.fork({ clear: true })))
    expect(invalidReg.executionPath.page).toBe('scan')
    expect(invalidReg.ids).toEqual([])
    expect(invalidReg.total).toBe(0)
    expect(invalidReg.tags).toEqual([])
    delete (globalThis as Record<string, unknown>)[BOOTSTRAP_REGISTRATIONS_FAILED_KEY]

    // 4. Malformed durable requirements fail closed
    await client.query(`UPDATE attachment_partitions SET access_resolver_requirements = '{"broken":true}'::jsonb WHERE code = 'privateAttachments'`)
    const malformed = await runLibraryQuery(orm.em.fork({ clear: true }), makeContainer(orm.em.fork({ clear: true })))
    expect(malformed.executionPath.page).toBe('scan')
    expect(malformed.ids).toEqual([])
    expect(malformed.total).toBe(0)
    expect(malformed.tags).toEqual([])
  })

  it('matches prefix wildcard selectors on primary and assignment targets and preserves listInLibrary exclusions on fast path', async () => {
    await insertPartition({
      code: 'privateAttachments',
      libraryExcludedEntities: ['inbox_ops:inbox_email'],
    })
    registerAttachmentAccessResolvers([{
      moduleId: 'clinical',
      resolvers: [{
        id: 'clinical.records',
        targetPartition: '*',
        targetEntity: 'clinical.*',
        resolve: async () => ({ ok: false, status: 404, reason: 'clinical_denied' }),
      }],
    }])

    const visibleId = await insertRow({
      entityId: 'attachments:library',
      fileName: 'general.pdf',
      storageMetadata: { tags: ['general-tag'] },
    })
    await insertRow({
      entityId: 'inbox_ops:inbox_email',
      fileName: 'excluded-email.pdf',
      storageMetadata: { tags: ['excluded-email-tag'] },
    })

    // Excluded inbox row is filtered out before fast-path probe; zero clinical rows exist -> fast_path!
    const fast = await runLibraryQuery(orm.em.fork({ clear: true }), makeContainer(orm.em.fork({ clear: true })))
    const fastRef = await runScanReference(orm.em.fork({ clear: true }), makeContainer(orm.em.fork({ clear: true })))
    expect(fast.executionPath).toEqual({ page: 'fast_path', facets: 'reused' })
    expect(fast.ids).toEqual([visibleId])
    expect(fast.total).toBe(1)
    expect(fast.tags).toEqual(['general-tag'])
    expect(fast).toMatchObject(fastRef)

    // Add a row referencing clinical.patient via assignment -> must trigger scan and be denied
    await insertRow({
      entityId: 'attachments:library',
      fileName: 'clinical-assigned.pdf',
      storageMetadata: {
        tags: ['clinical-secret'],
        assignments: [{ type: 'clinical.patient', id: randomUUID() }],
      },
    })
    const scanned = await runLibraryQuery(orm.em.fork({ clear: true }), makeContainer(orm.em.fork({ clear: true })))
    const scanRef = await runScanReference(orm.em.fork({ clear: true }), makeContainer(orm.em.fork({ clear: true })))
    expect(scanned.executionPath).toEqual({ page: 'scan', facets: 'reused' })
    expect(scanned.ids).toEqual([visibleId])
    expect(scanned.total).toBe(1)
    expect(scanned.tags).toEqual(['general-tag'])
    expect(scanned).toMatchObject(scanRef)
  })

  it('keeps superadmin all-organizations view on live scan and fails closed with 504 on slow subject projection', async () => {
    await insertPartition({ code: 'privateAttachments' })
    const org1Row = await insertRow({ entityId: 'attachments:library', organizationId: orgId, fileName: 'org1.pdf', storageMetadata: { tags: ['org1'] } })
    const org2Row = await insertRow({ entityId: 'attachments:library', organizationId: otherOrgId, fileName: 'org2.pdf', storageMetadata: { tags: ['org2'] } })

    const allOrgs = await runLibraryQuery(
      orm.em.fork({ clear: true }),
      makeContainer(orm.em.fork({ clear: true }), { isSuperAdmin: true, organizations: null }),
      { scope: { tenantId, organizationId: null }, isSuperAdmin: true },
    )
    expect(allOrgs.executionPath).toEqual({ page: 'scan', facets: 'reused' })
    expect(allOrgs.ids.sort()).toEqual([org1Row, org2Row].sort())
    expect(allOrgs.total).toBe(2)
    expect(allOrgs.tags).toEqual(['org1', 'org2'])

    // Slow subject projection exceeding deadline -> 504 without partial results
    const slowContainer = makeContainer(orm.em.fork({ clear: true }), {
      loadAclImpl: () => new Promise((resolve) => setTimeout(() => resolve({ isSuperAdmin: false, organizations: [orgId] }), 200)),
    })
    await expect(runLibraryQuery(
      orm.em.fork({ clear: true }),
      slowContainer,
      { deadline: Date.now() + 25 },
    )).rejects.toMatchObject({ status: 504 })
  })

  it('handles legacy single-object assignments, custom entities, ambient transactions, and >100-row keyset facet scans', async () => {
    await insertPartition({ code: 'privateAttachments' })
    await insertPartition({ code: 'productsMedia', isPublic: true })

    await client.query(
      `INSERT INTO custom_entities (entity_id, label, access_restricted, tenant_id, organization_id)
       VALUES ($1, $2, false, $3, $4), ($5, $6, true, $3, $4)`,
      ['custom:open_board', 'Open Board', tenantId, orgId, 'custom:secret_vault', 'Secret Vault'],
    )

    registerAttachmentAccessResolvers([{
      moduleId: 'documents',
      resolvers: [{
        id: 'documents.document-attachments',
        targetPartition: 'privateAttachments',
        targetEntity: 'documents:document',
        resolve: async () => ({ ok: false, status: 404, reason: 'not_found' }),
      }],
    }])

    // Legacy single-object assignment (non-protected) must never crash CASE-guarded jsonb_array_elements
    const legacyObjId = await insertRow({
      entityId: 'attachments:library',
      fileName: 'legacy-obj.pdf',
      storageMetadata: {
        tags: ['legacy-obj'],
        assignments: { type: 'catalog:catalog_product', id: randomUUID() },
      },
    })
    const openCustomId = await insertRow({
      entityId: 'custom:open_board',
      fileName: 'open-custom.pdf',
      storageMetadata: { tags: ['custom-open'] },
    })
    await insertRow({
      entityId: 'custom:secret_vault',
      fileName: 'secret-custom.pdf',
      storageMetadata: { tags: ['custom-secret'] },
    })

    // Run inside an ambient READ COMMITTED transaction to prove REQUIRES_NEW opens an isolated REPEATABLE READ snapshot
    const customFeatures = ['attachments.view', 'catalog.products.view', 'entities.records.view']
    const outerEm = orm.em.fork({ clear: true })
    const customFast = await outerEm.transactional(async (ambientEm) =>
      runLibraryQuery(
        ambientEm,
        makeContainer(ambientEm, { features: customFeatures }),
      ),
    )
    const customRef = await runScanReference(
      orm.em.fork({ clear: true }),
      makeContainer(orm.em.fork({ clear: true }), { features: customFeatures }),
    )
    expect(customFast.executionPath).toEqual({ page: 'fast_path', facets: 'reused' })
    expect(customFast.ids.sort()).toEqual([legacyObjId, openCustomId].sort())
    expect(customFast.tags).toEqual(['custom-open', 'legacy-obj'])
    expect(customFast).toMatchObject(customRef)

    // Multi-batch (>100 rows) filtered facet scan exercises keyset cursor (a.id > lastFacetId) + scanEm.clear()
    await insertRow({
      entityId: 'documents:document',
      partitionCode: 'privateAttachments',
      fileName: 'denied-doc-trigger.pdf',
      storageMetadata: { tags: ['denied-doc-tag'] },
    })
    for (let index = 0; index < 210; index += 1) {
      await insertRow({
        entityId: 'catalog:catalog_product',
        partitionCode: 'productsMedia',
        fileName: `bulk-${String(index).padStart(3, '0')}.pdf`,
        storageMetadata: { tags: [`bulk-tag-${index % 7}`] },
      })
    }
    const filtered = await runLibraryQuery(
      orm.em.fork({ clear: true }),
      makeContainer(orm.em.fork({ clear: true }), { features: customFeatures }),
      { partition: 'productsMedia', offset: 0, limit: 15 },
    )
    const filteredRef = await runScanReference(
      orm.em.fork({ clear: true }),
      makeContainer(orm.em.fork({ clear: true }), { features: customFeatures }),
      { partition: 'productsMedia', offset: 0, limit: 15 },
    )
    expect(filtered.executionPath).toEqual({ page: 'fast_path', facets: 'scan' })
    expect(filtered.total).toBe(210)
    expect(filtered.ids).toEqual(filteredRef.ids)
    expect(filtered.tags).toEqual(filteredRef.tags)
    expect(filtered.tags).not.toContain('denied-doc-tag')
    expect(filtered.tags).toContain('bulk-tag-6')
    expect(filtered.tags).toContain('legacy-obj')
  })

  it('detaches custom-entity parent lookups from useContext=true request EMs so swallowed DB errors cannot abort tx (25P02)', async () => {
    await insertPartition({ code: 'privateAttachments' })
    const allowedId = await insertRow({
      entityId: 'attachments:library',
      fileName: 'safe-library.pdf',
      storageMetadata: { tags: ['safe-tag'] },
    })
    await insertRow({
      entityId: 'custom:missing_table_probe',
      fileName: 'unknown-custom.pdf',
      storageMetadata: { tags: ['hidden-custom'] },
    })

    // Rename custom_entities so classifyRecordsEntity hits PG 42P01 and swallows it.
    // On a production useContext: true request EM, running that query inside tx would
    // leave tx in aborted 25P02 state and crash subsequent page/count/tag queries with 500.
    await client.query('ALTER TABLE custom_entities RENAME TO custom_entities_temporarily_missing')
    try {
      const requestLikeEm = orm.em.fork({ clear: true, useContext: true })
      const result = await runLibraryQuery(
        requestLikeEm,
        makeContainer(requestLikeEm, { features: ['attachments.view'] }),
      )
      expect(result.executionPath).toEqual({ page: 'fast_path', facets: 'reused' })
      expect(result.ids).toEqual([allowedId])
      expect(result.total).toBe(1)
      expect(result.tags).toEqual(['safe-tag'])
    } finally {
      await client.query('ALTER TABLE custom_entities_temporarily_missing RENAME TO custom_entities')
    }
  })

  it('enforces pre-projection baseline scope parity when auth.orgId mismatches scope.organizationId', async () => {
    await insertPartition({ code: 'privateAttachments' })
    await insertRow({
      entityId: 'attachments:library',
      fileName: 'org1-file.pdf',
      storageMetadata: { tags: ['org1-tag'] },
    })
    const loadAcl = jest.fn(async () => ({ isSuperAdmin: true, organizations: null }))
    const mismatchedAuth = { sub: userId, tenantId, orgId: otherOrgId, isSuperAdmin: false }
    const em = orm.em.fork({ clear: true, useContext: true })
    const container = makeContainer(em, { loadAclImpl: loadAcl })
    const partitions = await em.find(AttachmentPartition, attachmentPartitionVisibility({ tenantId, organizationId: orgId }))

    const fast = await listAuthorizedLibraryAttachments({
      em,
      container,
      auth: mismatchedAuth,
      scope: { tenantId, organizationId: orgId },
      partitions,
      excludedEntityIds: [],
      filters: { tags: [] },
      pagination: { offset: 0, limit: 25 },
      sort: { column: 'a.created_at', dir: 'desc' },
      context: createAttachmentAccessContext(container),
    })
    expect(fast.executionPath).toEqual({ page: 'fast_path', facets: 'reused' })
    expect(fast.records).toEqual([])
    expect(fast.total).toBe(0)
    expect(fast.tags).toEqual([])
    expect(loadAcl).not.toHaveBeenCalled()
  })

  it('isolates RBAC projection queries from tx ALS and short-circuits scope-denied filtered facets without 25P02 or full-table fallback', async () => {
    await insertPartition({ code: 'privateAttachments' })
    await insertPartition({ code: 'productsMedia', isPublic: true })

    const resolveDoc = jest.fn(async () => ({ ok: true as const }))
    registerAttachmentAccessResolvers([{
      moduleId: 'documents',
      resolvers: [{
        id: 'documents.document-attachments',
        targetPartition: 'privateAttachments',
        targetEntity: 'documents:document',
        resolve: resolveDoc,
      }],
    }])

    await insertRow({
      entityId: 'catalog:catalog_product',
      partitionCode: 'productsMedia',
      fileName: 'prod.pdf',
      storageMetadata: { tags: ['prod-tag'] },
    })
    await insertRow({
      entityId: 'documents:document',
      partitionCode: 'privateAttachments',
      fileName: 'secret-doc.pdf',
      storageMetadata: { tags: ['doc-tag'] },
    })

    // Simulate DefaultOrganizationHierarchyService holding the production useContext: true
    // request EM and hitting a DB error during rbacService.loadAcl inside a filtered request.
    const requestEm = orm.em.fork({ clear: true, useContext: true })
    const loadAcl = jest.fn(async () => {
      // Query through the useContext=true requestEm: if bound to tx via ALS, this 42P01
      // would poison tx into 25P02 and crash subsequent snapshot statements.
      await requestEm.findOne(CustomEntity, { id: 'not-a-valid-uuid' })
      return { isSuperAdmin: false, organizations: [orgId] }
    })

    const denied = await runLibraryQuery(
      requestEm,
      makeContainer(requestEm, { loadAclImpl: loadAcl }),
      { partition: 'productsMedia' },
    )
    expect(denied.executionPath).toEqual({ page: 'fast_path', facets: 'fast_path' })
    expect(denied.ids).toEqual([])
    expect(denied.total).toBe(0)
    expect(denied.tags).toEqual([])
    expect(loadAcl).toHaveBeenCalledTimes(1)
    expect(resolveDoc).not.toHaveBeenCalled()

    // Also prove that when a service invoked by loadAcl swallows a DB error on the
    // production useContext: true requestEm and still resolves ACL, tx stays healthy
    // (never enters 25P02) and finishes page/count/tag queries cleanly.
    const resilientRequestEm = orm.em.fork({ clear: true, useContext: true })
    const swallowedDbErrorLoadAcl = jest.fn(async () => {
      try {
        await resilientRequestEm.findOne(CustomEntity, { id: 'not-a-valid-uuid' })
      } catch {
        // Simulates a service (e.g. hierarchy/cache fallback) swallowing a DB error.
      }
      return { isSuperAdmin: false, organizations: [orgId] }
    })
    const survived = await runLibraryQuery(
      resilientRequestEm,
      makeContainer(resilientRequestEm, { loadAclImpl: swallowedDbErrorLoadAcl }),
      { partition: 'productsMedia' },
    )
    expect(survived.executionPath).toEqual({ page: 'fast_path', facets: 'scan' })
    expect(survived.total).toBe(1)
    expect(survived.ids).toHaveLength(1)
    expect(swallowedDbErrorLoadAcl).toHaveBeenCalledTimes(1)
  })
})
