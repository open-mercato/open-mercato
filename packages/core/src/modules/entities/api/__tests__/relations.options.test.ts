/** @jest-environment node */
import { GET, metadata } from '@open-mercato/core/modules/entities/api/relations/options'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'
import type { AccessScopeQueryHook } from '@open-mercato/shared/lib/access/types'
import type { QueryOptions } from '@open-mercato/shared/lib/query/types'
import { prepareQueryRowAccess } from '@open-mercato/shared/lib/query/row-access'

const mockResolveOrganizationScopeForRequest = jest.fn<Promise<OrganizationScope>, [unknown]>()
const mockGetSelectedOrganizationFromRequest = jest.fn((_request: Request): string | null => null)

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (args: unknown) => mockResolveOrganizationScopeForRequest(args),
  getSelectedOrganizationFromRequest: (request: Request) => mockGetSelectedOrganizationFromRequest(request),
}))

const mockQE = {
  query: jest.fn(async (): Promise<{ items: Array<Record<string, unknown>> }> => ({
    items: [
      { id: 'rec-1', title: 'Alpha' },
      { id: 'rec-2', title: 'Beta' },
    ],
  })),
}

// Entity ids the fake ORM metadata knows about, keyed by the class name the
// resolver derives from the id's entity segment.
const mockRelationAccess = jest.fn()

const registeredTables: Record<string, string> = {
  CustomerInteraction: 'customer_interactions', StaffTimeEntry: 'staff_time_entries', Attachment: 'attachments', SalesDocumentAddress: 'sales_document_addresses',
  StaffTimeProject: 'staff_time_projects', StaffTimeTask: 'staff_time_tasks', StaffTimeReport: 'staff_time_reports',
  CatalogProduct: 'catalog_products', CustomerUser: 'customer_users',
  CatalogProductVariant: 'catalog_product_variants',
  CheckoutTransaction: 'checkout_transactions',
  CustomerEntity: 'customer_entities', CustomerPersonProfile: 'customer_person_profiles', SalesOrder: 'sales_orders', User: 'users',
}
const labelProperties: Record<string, Record<string, string>> = {
  customer_interactions: { title: 'title' },
  staff_time_entries: { notes: 'notes' }, attachments: { fileName: 'file_name' },
  catalog_products: { title: 'title' },
  catalog_product_variants: { sku: 'sku' },
  checkout_transactions: { email: 'email', firstName: 'first_name', lastName: 'last_name' },
  customer_entities: { title: 'title' },
  customer_person_profiles: { displayName: 'display_name' },
  customer_users: { displayName: 'display_name', email: 'email', passwordHash: 'password_hash' },
  entries: { externalReference: 'external_reference' },
  sales_orders: { title: 'title' },
}

const mockRbac = { userHasAllFeatures: jest.fn(async () => true), loadAcl: jest.fn(async () => ({ isSuperAdmin: true })) }

const mockEm = {
  // Custom (doc-storage) entities: registered rows make an id queryable.
  findOne: jest.fn(async (_entity: unknown, where: { entityId?: string }) => (
    typeof where?.entityId === 'string' && where.entityId.startsWith('virtual:')
      ? { labelField: null }
      : null
  )),
  getMetadata: () => ({
    find: (className: string) => (
      registeredTables[className] ? { tableName: registeredTables[className] } : undefined
    ),
    getAll: () => new Map(Object.entries(registeredTables).map(([className, tableName]) => [
      className,
      {
        tableName,
        properties: Object.fromEntries(Object.entries({ id: 'id', ...labelProperties[tableName] }).map(
          ([name, column]) => [name, { name, fieldNames: [column] }],
        )),
      },
    ])),
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (key: string) => {
      if (key.startsWith('relationOptionAccess:')) return mockRelationAccess()
      if (key === 'queryEngine') return mockQE
      if (key === 'rbacService') return mockRbac
      return mockEm
    },
  }),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: () => ({ sub: 'actor', orgId: 'org', tenantId: 't1', roles: ['admin'] }),
}))

jest.mock('@open-mercato/core/modules/entities/lib/entityClassification', () => ({
  classifyRecordsEntity: async (_em: unknown, entityId: string) => ({
    kind: entityId.startsWith('virtual:') ? 'custom' : ['p:0', 'nosuch:thing', 'person'].includes(entityId) ? 'unknown' : 'system', restricted: entityId === 'virtual:restricted',
  }),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  getModules: () => [{ customEntities: [
    { id: 'staff:staff_time_entry', labelField: 'notes' },
    { id: 'attachments:attachment', labelField: 'fileName' },
    { id: 'staff:staff_time_project', labelField: 'name' },
    { id: 'staff:staff_time_report', labelField: 'title' },
    { id: 'staff:staff_time_task', labelField: 'title' },
    { id: 'third_party:staff_time_entry', labelField: 'notes' },
    { id: 'sales:sales_document_address', labelField: 'name' },
    { id: 'customers:customer_entity', labelField: 'title' },
    { id: 'customers:customer_interaction', labelField: 'title' },
    { id: 'customers:customer_person_profile', labelField: 'displayName' },
    { id: 'catalog:catalog_product', labelField: 'name' },
    { id: 'checkout:checkout_transaction', labelField: 'id' },
    { id: 'catalog:catalog_product_variant', labelField: 'sku' },
    { id: 'customer_accounts:customer_user', labelField: 'displayName' },
    { id: 'third_party:entry', labelField: 'externalReference' },
    { id: 'virtual:contacts', labelField: 'displayName' },
  ] }],
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

describe('GET /api/entities/relations/options', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin: true })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({ tenantId: 't1', selectedId: 'org', filterIds: ['org'], allowedIds: ['org'] })
    mockGetSelectedOrganizationFromRequest.mockReturnValue(null)
  })

  it.each([
    'attachments:attachment',
    'customers:customer_interaction',
    'staff:staff_time_entry',
    'staff:staff_time_project',
    'staff:staff_time_report',
    'staff:staff_time_task',
  ])('fails closed when %s has no owning record policy', async (entityId) => {
    mockRelationAccess.mockReturnValueOnce(undefined)
    const response = await GET(new Request(`http://x/api/entities/relations/options?entityId=${entityId}`))
    expect(response.status).toBe(403)
    expect(mockEm.findOne).not.toHaveBeenCalled()
    expect(mockQE.query).not.toHaveBeenCalled()
  })

  it('rejects a separately declared alias for a record-protected table', async () => {
    const response = await GET(new Request('http://x/api/entities/relations/options?entityId=third_party:staff_time_entry'))
    expect(response.status).toBe(403)
    expect(mockRelationAccess).not.toHaveBeenCalled()
    expect(mockQE.query).not.toHaveBeenCalled()
  })

  it('keeps Sales address reads in the owning order or quote endpoint', async () => {
    const response = await GET(new Request('http://x/api/entities/relations/options?entityId=sales:sales_document_address'))
    expect(response.status).toBe(403)
    expect(mockQE.query).not.toHaveBeenCalled()
  })

  it.each([
    ['staff:staff_time_entry', 'notes'],
    ['customers:customer_interaction', 'title'],
  ])('intersects %s search with the owning module scope and keeps search on encrypted labels', async (entityId, labelField) => {
    const filters = { staff_member_id: 'staff-1', $or: [{ time_project_id: 'project-1' }] }
    mockRelationAccess.mockReturnValueOnce(async () => ({ filters }))
    mockQE.query.mockResolvedValueOnce({ items: [{ id: 'entry-1', [labelField]: 'Allowed' }] })
    const response = await GET(new Request(`http://x/api/entities/relations/options?entityId=${entityId}&q=allowed`))
    expect(mockQE.query).toHaveBeenCalledWith(entityId, expect.objectContaining({
      tenantId: 't1',
      organizationId: 'org',
      filters: { $and: [{ tenant_id: 't1', organization_id: 'org' }, { [labelField]: { $ilike: '%allowed%' } }, filters] },
    }))
    expect(mockQE.query.mock.calls[0]?.[1]).not.toHaveProperty('omitAutomaticTenantOrgScope')
    await expect(response.json()).resolves.toEqual({ items: [{ value: 'entry-1', label: 'Allowed' }] })
  })

  it('returns no labels when the staff interceptor denies access', async () => {
    mockRelationAccess.mockReturnValueOnce(async () => null)
    const response = await GET(new Request('http://x/api/entities/relations/options?entityId=staff:staff_time_entry'))
    await expect(response.json()).resolves.toEqual({ items: [] })
    expect(mockQE.query).not.toHaveBeenCalled()
  })

  it('searches and projects attachment labels only for owner-authorized ids', async () => {
    const authorizeIds = jest.fn(async () => ['allowed'])
    mockRelationAccess.mockReturnValueOnce(async () => ({ authorizeIds }))
    mockQE.query
      .mockResolvedValueOnce({ items: [{ id: 'allowed' }, { id: 'denied' }] })
      .mockResolvedValueOnce({ items: [{ id: 'allowed', file_name: 'Allowed.pdf' }] })
    const response = await GET(new Request('http://x/api/entities/relations/options?entityId=attachments:attachment&q=pdf'))
    expect(mockQE.query).toHaveBeenNthCalledWith(1, 'attachments:attachment', expect.objectContaining({
      fields: ['id'],
      decryptEncryptedFields: false,
      filters: { $and: [{ tenant_id: 't1', organization_id: 'org' }, {}] },
    }))
    expect(authorizeIds).toHaveBeenCalledWith(['allowed', 'denied'])
    expect(mockQE.query).toHaveBeenNthCalledWith(2, 'attachments:attachment', expect.objectContaining({
      filters: { $and: [{ tenant_id: 't1', organization_id: 'org' }, { file_name: { $ilike: '%pdf%' } }, { id: { $in: ['allowed'] } }] },
    }))
    expect(mockQE.query.mock.calls[1][1].decryptEncryptedFields).toBeUndefined()
    await expect(response.json()).resolves.toEqual({ items: [{ value: 'allowed', label: 'Allowed.pdf' }] })
  })

  it('skips label projection when no attachment is authorized', async () => {
    mockRelationAccess.mockReturnValueOnce(async () => ({ authorizeIds: async () => [] }))
    mockQE.query.mockResolvedValueOnce({ items: [{ id: 'denied' }] })
    const response = await GET(new Request('http://x/api/entities/relations/options?entityId=attachments:attachment&ids=denied'))
    await expect(response.json()).resolves.toEqual({ items: [] })
    expect(mockQE.query).toHaveBeenCalledTimes(1)
  })

  it('supports id-scoped lookups through the existing relation options permission surface', async () => {
    const req = new Request(
      'http://x/api/entities/relations/options?entityId=virtual:case_study&labelField=title&ids=rec-1,rec-2',
    )

    const res = await GET(req)

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({
      items: [
        { value: 'rec-1', label: 'Alpha' },
        { value: 'rec-2', label: 'Beta' },
      ],
    })
    expect(mockQE.query).toHaveBeenCalledWith(
      'virtual:case_study',
      expect.objectContaining({
        tenantId: 't1',
        organizationId: 'org',
        fields: ['id', 'title'],
        filters: { id: { $in: ['rec-1', 'rec-2'] } },
        page: { page: 1, pageSize: 2 },
      }),
    )
  })

  it('allows a non-superadmin with catalog view authority to look up declared variants', async () => {
    mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin: false })

    const response = await GET(new Request('http://x/api/entities/relations/options?entityId=catalog:catalog_product_variant'))

    expect(response.status).toBe(200)
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith('actor', ['catalog.products.view'], { tenantId: 't1', organizationId: 'org' })
    expect(mockQE.query).toHaveBeenCalledWith('catalog:catalog_product_variant', expect.objectContaining({
      tenantId: 't1',
      organizationId: 'org',
      fields: ['id', 'sku'],
    }))
  })

  it.each([
    ['catalog:catalog_product', '', 'title'],
    ['catalog:catalog_product', 'name', 'title'],
    ['customer_accounts:customer_user', '', 'display_name'],
    ['customer_accounts:customer_user', 'displayName', 'display_name'],
    ['customer_accounts:customer_user', 'display_name', 'display_name'],
  ])('projects and searches the stored label for %s (%s)', async (entityId, selector, column) => {
    mockQE.query.mockResolvedValueOnce({ items: [{ id: 'record-1', [column]: 'Atlas' }] })
    const params = new URLSearchParams({ entityId, labelField: selector, q: 'Atlas' })
    const response = await GET(new Request(`http://x/api/entities/relations/options?${params}`))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ items: [{ value: 'record-1', label: 'Atlas' }] })
    expect(mockQE.query).toHaveBeenCalledWith(entityId, expect.objectContaining({
      fields: ['id', column],
      filters: { [column]: { $ilike: '%Atlas%' } },
    }))
  })

  it('does not allow a secret ORM property or column as a label', async () => {
    for (const labelField of ['passwordHash', 'password_hash']) {
      const response = await GET(new Request(`http://x/api/entities/relations/options?entityId=customer_accounts:customer_user&labelField=${labelField}`))
      expect(response.status).toBe(400)
    }
    expect(mockQE.query).not.toHaveBeenCalled()
  })

  it('keeps the snake_case selector for a declared custom document label', async () => {
    mockQE.query.mockResolvedValueOnce({ items: [{ id: 'contact-1', display_name: 'Ada' }] })
    const response = await GET(new Request('http://x/api/entities/relations/options?entityId=virtual:contacts&labelField=display_name'))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ items: [{ value: 'contact-1', label: 'Ada' }] })
    expect(mockQE.query).toHaveBeenCalledWith('virtual:contacts', expect.objectContaining({
      fields: ['id', 'display_name'],
      forceCustomEntityStorage: true,
    }))
  })

  it('uses the selected organization for target permissions and relation records', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      tenantId: 't1', selectedId: 'selected-org', filterIds: ['selected-org'], allowedIds: ['org', 'selected-org'],
    })
    const request = new Request('http://x/api/entities/relations/options?entityId=sales:sales_order&labelField=title', {
      headers: { cookie: 'om_selected_org=selected-org' },
    })

    const response = await GET(request)

    expect(response.status).toBe(200)
    expect(mockResolveOrganizationScopeForRequest).toHaveBeenCalledWith(expect.objectContaining({ request }))
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith('actor', ['sales.orders.view'], { tenantId: 't1', organizationId: 'selected-org' })
    expect(mockQE.query).toHaveBeenCalledWith('sales:sales_order', expect.objectContaining({ tenantId: 't1', organizationId: 'selected-org' }))
    expect(mockEm.findOne).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      $or: [
        { tenantId: 't1', organizationId: 'selected-org' },
        { tenantId: 't1', organizationId: null },
        { tenantId: null, organizationId: null },
      ],
    }), expect.anything())
  })

  it('does not reuse home-organization target permissions for the selected organization', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      tenantId: 't1', selectedId: 'selected-org', filterIds: ['selected-org'], allowedIds: ['org', 'selected-org'],
    })
    mockRbac.userHasAllFeatures.mockResolvedValueOnce(false)

    const response = await GET(new Request('http://x/api/entities/relations/options?entityId=sales:sales_order&labelField=title'))

    expect(response.status).toBe(403)
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith('actor', ['sales.orders.view'], { tenantId: 't1', organizationId: 'selected-org' })
    expect(mockQE.query).not.toHaveBeenCalled()
  })

  it('rejects a concrete selection lost while binding the feature-filtered organization scope', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      tenantId: 't1', selectedId: null, filterIds: ['org', 'selected-org'], allowedIds: ['org', 'selected-org'],
    })
    mockGetSelectedOrganizationFromRequest.mockReturnValueOnce('unavailable-org')

    const response = await GET(new Request('http://x/api/entities/relations/options?entityId=virtual:example&labelField=title'))

    expect(response.status).toBe(403)
    expect(mockEm.findOne).not.toHaveBeenCalled()
    expect(mockQE.query).not.toHaveBeenCalled()
  })

  it.each<OrganizationScope>([
    { tenantId: 't1', selectedId: 'org', filterIds: ['org'], allowedIds: ['org'], selectionRejected: true },
    { tenantId: 't1', selectedId: null, filterIds: [], allowedIds: ['org'] },
    { tenantId: 't1', selectedId: null, filterIds: null, allowedIds: [] },
    { tenantId: null, selectedId: null, filterIds: null, allowedIds: null },
  ])('denies rejected or empty organization scope before querying data: %j', async (scope) => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(scope)

    const response = await GET(new Request('http://x/api/entities/relations/options?entityId=virtual:example&labelField=title'))

    expect(response.status).toBe(403)
    expect(mockEm.findOne).not.toHaveBeenCalled()
    expect(mockQE.query).not.toHaveBeenCalled()
  })

  it('retains finite allowed organization filters for an all-organization selection', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      tenantId: 't1', selectedId: null, filterIds: ['org', 'selected-org'], allowedIds: ['org', 'selected-org'],
    })

    const response = await GET(new Request('http://x/api/entities/relations/options?entityId=virtual:example&labelField=title'))

    expect(response.status).toBe(200)
    expect(mockQE.query).toHaveBeenCalledWith('virtual:example', expect.objectContaining({ tenantId: 't1', organizationIds: ['org', 'selected-org'] }))
    expect(mockQE.query).toHaveBeenCalledWith('virtual:example', expect.not.objectContaining({ organizationId: expect.anything() }))
  })

  it('returns only the requested safe route context fields', async () => {
    mockQE.query.mockResolvedValueOnce({
      items: [
        { id: 'rec-1', title: 'Ada Lovelace', kind: 'person' },
      ],
    })

    const req = new Request(
      'http://x/api/entities/relations/options?entityId=customers:customer_entity&labelField=title&ids=rec-1&routeContextFields=kind,email',
    )

    const res = await GET(req)

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({
      items: [
        { value: 'rec-1', label: 'Ada Lovelace', routeContext: { kind: 'person' } },
      ],
    })
    expect(mockQE.query).toHaveBeenCalledWith(
      'customers:customer_entity',
      expect.objectContaining({
        fields: ['id', 'title', 'kind'],
        filters: { id: 'rec-1' },
        page: { page: 1, pageSize: 1 },
      }),
    )
  })

  it('caps pageSize at 100 even when more ids are requested', async () => {
    const manyIds = Array.from({ length: 300 }, (_, index) => `id-${index}`).join(',')
    mockQE.query.mockResolvedValueOnce({ items: [] })

    const req = new Request(
      `http://x/api/entities/relations/options?entityId=virtual:example&labelField=title&ids=${manyIds}`,
    )

    const res = await GET(req)

    expect(res.status).toBe(200)
    expect(mockQE.query).toHaveBeenCalledWith(
      'virtual:example',
      expect.objectContaining({
        page: { page: 1, pageSize: 100 },
      }),
    )
  })

  // #4949: a relation custom field whose `relatedEntityId` was never filled in sent
  // `entityId=p:0`; the query engine guessed a table name for it and Postgres raised
  // `relation "0s" does not exist`, surfacing as a 500 on every render of the section.
  it.each([
    ['a half-configured placeholder id', 'p:0'],
    ['a well-formed id no entity backs', 'nosuch:thing'],
    ['an id without a module segment', 'person'],
  ])('answers with an empty option list for %s', async (_label, entityId) => {
    const req = new Request(
      `http://x/api/entities/relations/options?entityId=${encodeURIComponent(entityId)}`,
    )

    const res = await GET(req)

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ items: [] })
    expect(mockQE.query).not.toHaveBeenCalled()
  })

  it('still queries a registered ORM entity that has no custom entity row', async () => {
    mockQE.query.mockResolvedValueOnce({ items: [] })

    const req = new Request(
      'http://x/api/entities/relations/options?entityId=customers:customer_entity&labelField=title',
    )

    const res = await GET(req)

    expect(res.status).toBe(200)
    expect(mockEm.findOne).toHaveBeenCalled()
    expect(mockQE.query).toHaveBeenCalledWith('customers:customer_entity', expect.any(Object))
  })

  it('defaults to pageSize 50 when no ids are provided', async () => {
    mockQE.query.mockResolvedValueOnce({ items: [] })

    const req = new Request(
      'http://x/api/entities/relations/options?entityId=virtual:example&labelField=title',
    )

    const res = await GET(req)

    expect(res.status).toBe(200)
    expect(mockQE.query).toHaveBeenCalledWith(
      'virtual:example',
      expect.objectContaining({
        page: { page: 1, pageSize: 50 },
      }),
    )
  })

  it.each(['security:user_mfa_method', 'directory:tenant', 'auth:session'])('rejects sensitive target %s before querying data', async (entityId) => {
    const response = await GET(new Request(`http://x/api/entities/relations/options?entityId=${entityId}&labelField=secret`))
    expect(response.status).toBe(403)
    expect(mockQE.query).not.toHaveBeenCalled()
  })

  it('requires the target view feature even with the metadata feature', async () => {
    mockRbac.userHasAllFeatures.mockResolvedValue(false)
    const response = await GET(new Request('http://x/api/entities/relations/options?entityId=sales:sales_order&labelField=title'))
    expect(response.status).toBe(403)
    expect(mockQE.query).not.toHaveBeenCalled()
  })

  it.each(['password_hash', 'secret', 'cf:private', 'title,title'])('rejects unsafe label %s before querying data', async (labelField) => {
    const response = await GET(new Request(`http://x/api/entities/relations/options?entityId=virtual:example&labelField=${encodeURIComponent(labelField)}`))
    expect(response.status).toBe(400)
    expect(mockQE.query).not.toHaveBeenCalled()
  })

  it('enforces restricted custom entity ACL', async () => {
    mockRbac.userHasAllFeatures.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    const response = await GET(new Request('http://x/api/entities/relations/options?entityId=virtual:restricted&labelField=title'))
    expect(response.status).toBe(403)
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledTimes(2)
    expect(mockQE.query).not.toHaveBeenCalled()
  })

  it('denies metadata-only access to unrestricted custom records before reading labels', async () => {
    mockRbac.userHasAllFeatures.mockResolvedValue(false)
    const response = await GET(new Request('http://x/api/entities/relations/options?entityId=virtual:example&labelField=title&tenantId=foreign'))
    expect(response.status).toBe(403)
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith('actor', ['entities.records.view'], { tenantId: 't1', organizationId: 'org' })
    expect(mockQE.query).not.toHaveBeenCalled()
    expect(mockEm.findOne).not.toHaveBeenCalled()
  })

  it('allows a custom-record reader through the scoped relation query', async () => {
    const response = await GET(new Request('http://x/api/entities/relations/options?entityId=virtual:example&labelField=title&ids=rec-1'))
    expect(response.status).toBe(200)
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith('actor', ['entities.records.view'], { tenantId: 't1', organizationId: 'org' })
    expect(mockQE.query).toHaveBeenCalledWith('virtual:example', expect.objectContaining({ tenantId: 't1', organizationId: 'org', forceCustomEntityStorage: true }))
  })

  it('does not turn a third-party declaration into an implicit system-data grant', async () => {
    registeredTables.Entry = 'entries'
    mockRbac.loadAcl.mockResolvedValueOnce({ isSuperAdmin: false })
    const response = await GET(new Request('http://x/api/entities/relations/options?entityId=third_party:entry&labelField=externalReference'))
    expect(response.status).toBe(403)
    expect(mockQE.query).not.toHaveBeenCalled()
    delete registeredTables.Entry
  })

  it('checks mapped target permissions using the authenticated scope', async () => {
    const response = await GET(new Request('http://x/api/entities/relations/options?entityId=sales:sales_order&labelField=title&tenantId=foreign'))
    expect(response.status).toBe(200)
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith('actor', ['sales.orders.view'], { tenantId: 't1', organizationId: 'org' })
    expect(mockQE.query).toHaveBeenCalledWith('sales:sales_order', expect.objectContaining({ tenantId: 't1', organizationId: 'org' }))
  })

  it('keeps declared customer profile labels readable by an authorized non-superadmin', async () => {
    mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin: false })
    mockQE.query.mockResolvedValueOnce({ items: [{ id: 'person-1', display_name: 'Ada Lovelace' }] })
    const response = await GET(new Request('http://x/api/entities/relations/options?entityId=customers:customer_person_profile&labelField=displayName'))
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ items: [{ value: 'person-1', label: 'Ada Lovelace' }] })
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith('actor', ['customers.people.view'], { tenantId: 't1', organizationId: 'org' })
    expect(mockQE.query).toHaveBeenCalledWith('customers:customer_person_profile', expect.objectContaining({ fields: ['id', 'display_name'] }))
  })

  describe('catalog viewer without entity definitions access (#10485)', () => {
    const grantOnly = (granted: string[]) => {
      mockRbac.userHasAllFeatures.mockImplementation(async (...args: unknown[]) => (
        (args[1] as string[]).every((feature) => granted.includes(feature))
      ))
    }

    beforeEach(() => {
      mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin: false })
      grantOnly(['catalog.products.view'])
    })

    it('does not require entity definitions access at the route guard', () => {
      expect(metadata.GET).toEqual({ requireAuth: true })
    })

    it.each([
      ['q=Alpha', { title: { $ilike: '%Alpha%' } }],
      ['ids=rec-1,rec-2', { id: { $in: ['rec-1', 'rec-2'] } }],
    ])('resolves product titles scoped to the selected organization with %s', async (query, filters) => {
      const response = await GET(new Request(`http://x/api/entities/relations/options?entityId=catalog:catalog_product&labelField=name&routeContextFields=kind&${query}`))

      expect(response.status).toBe(200)
      await expect(response.json()).resolves.toEqual({ items: [{ value: 'rec-1', label: 'Alpha' }, { value: 'rec-2', label: 'Beta' }] })
      expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith('actor', ['catalog.products.view'], { tenantId: 't1', organizationId: 'org' })
      expect(mockQE.query).toHaveBeenCalledTimes(1)
      expect(mockQE.query).toHaveBeenCalledWith('catalog:catalog_product', expect.objectContaining({
        tenantId: 't1',
        organizationId: 'org',
        fields: ['id', 'title'],
        filters,
      }))
    })

    it('excludes product ids from other organizations by querying only the selected organization', async () => {
      mockQE.query.mockResolvedValueOnce({ items: [{ id: 'own-product', title: 'Own' }] })

      const response = await GET(new Request('http://x/api/entities/relations/options?entityId=catalog:catalog_product&ids=own-product,foreign-product'))

      expect(response.status).toBe(200)
      await expect(response.json()).resolves.toEqual({ items: [{ value: 'own-product', label: 'Own' }] })
      expect(mockQE.query).toHaveBeenCalledWith('catalog:catalog_product', expect.objectContaining({
        tenantId: 't1',
        organizationId: 'org',
        filters: { id: { $in: ['own-product', 'foreign-product'] } },
      }))
      expect(mockQE.query).toHaveBeenCalledWith('catalog:catalog_product', expect.not.objectContaining({ organizationIds: expect.anything() }))
    })

    it('searches product titles while keeping the id filter and id label', async () => {
      mockQE.query.mockResolvedValueOnce({ items: [{ id: 'rec-1', title: 'Alpha' }] })

      const response = await GET(new Request('http://x/api/entities/relations/options?entityId=catalog:catalog_product&labelField=id&q=Alpha&ids=rec-1'))

      expect(response.status).toBe(200)
      await expect(response.json()).resolves.toEqual({ items: [{ value: 'rec-1', label: 'rec-1' }] })
      expect(mockQE.query).toHaveBeenCalledWith('catalog:catalog_product', expect.objectContaining({
        fields: ['id'],
        filters: { id: 'rec-1', title: { $ilike: '%Alpha%' } },
      }))
    })

    it('denies product options once catalog view is removed', async () => {
      grantOnly([])

      const response = await GET(new Request('http://x/api/entities/relations/options?entityId=catalog:catalog_product&q=Alpha'))

      expect(response.status).toBe(403)
      expect(mockQE.query).not.toHaveBeenCalled()
    })

    it('denies an all-organizations selection', async () => {
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId: 't1', selectedId: null, filterIds: ['org', 'other-org'], allowedIds: ['org', 'other-org'],
      })

      const response = await GET(new Request('http://x/api/entities/relations/options?entityId=catalog:catalog_product'))

      expect(response.status).toBe(403)
      expect(mockQE.query).not.toHaveBeenCalled()
    })

    it.each([
      ['a non-product system entity', 'catalog:catalog_product_variant', ['catalog.products.view']],
      ['a custom entity', 'virtual:example', ['catalog.products.view', 'entities.records.view']],
    ])('keeps %s gated behind entity definitions access', async (_label, entityId, granted) => {
      grantOnly(granted)

      const response = await GET(new Request(`http://x/api/entities/relations/options?entityId=${entityId}&labelField=title`))

      expect(response.status).toBe(403)
      expect(mockQE.query).not.toHaveBeenCalled()
    })

    it.each(['sku', 'metadata'])('rejects the restricted label field %s', async (labelField) => {
      const response = await GET(new Request(`http://x/api/entities/relations/options?entityId=catalog:catalog_product&labelField=${labelField}`))

      expect([400, 403]).toContain(response.status)
      expect(mockQE.query).not.toHaveBeenCalled()
    })
  })

  it('preserves third-party declared labels', async () => {
    registeredTables.Entry = 'entries'
    mockQE.query.mockResolvedValueOnce({ items: [] })
    const response = await GET(new Request('http://x/api/entities/relations/options?entityId=third_party:entry&labelField=externalReference'))
    expect(response.status).toBe(200)
    expect(mockQE.query).toHaveBeenCalledWith('third_party:entry', expect.objectContaining({ fields: ['id', 'external_reference'] }))
    delete registeredTables.Entry
  })

  it('rejects email as a relation label on checkout_transactions to prevent PII exposure without checkout.viewPii', async () => {
    mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin: false })
    for (const labelField of ['email', 'firstName', 'first_name', 'lastName', 'last_name']) {
      const response = await GET(new Request(`http://x/api/entities/relations/options?entityId=checkout:checkout_transaction&labelField=${labelField}&q=jan`))
      expect(response.status).toBe(400)
    }
    expect(mockQE.query).not.toHaveBeenCalled()
  })

  it('defaults checkout_transactions relation options to id without projecting email', async () => {
    mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin: false })
    mockQE.query.mockResolvedValueOnce({ items: [{ id: 'tx-1' }] })
    const response = await GET(new Request('http://x/api/entities/relations/options?entityId=checkout:checkout_transaction&ids=tx-1'))
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ items: [{ value: 'tx-1', label: 'tx-1' }] })
    expect(mockQE.query).toHaveBeenCalledWith('checkout:checkout_transaction', expect.objectContaining({
      fields: ['id'],
      filters: { id: 'tx-1' },
    }))
  })

  describe('under a row-access query hook', () => {
    function governedQuery() {
      const hook: AccessScopeQueryHook = {
        governs: (entityId) => entityId.startsWith('customers:'),
        decide: jest.fn(async (_entityId, subject) => subject.kind === 'principal' && subject.userId === 'actor'
          ? { kind: 'unrestricted' as const }
          : { kind: 'deny' as const, reason: 'not-the-caller' }),
      }
      mockQE.query.mockImplementationOnce((async (entityId: string, options: QueryOptions) => {
        const access = await prepareQueryRowAccess(hook, entityId, options)
        if (access?.rootDenied) return { items: [] }
        return { items: [{ id: 'person-1', display_name: 'Ada Lovelace' }] }
      }) as never)
      return hook
    }

    it('reads a governed target with the calling user as the access subject', async () => {
      const hook = governedQuery()
      const response = await GET(new Request('http://x/api/entities/relations/options?entityId=customers:customer_person_profile&labelField=displayName'))

      expect(response.status).toBe(200)
      await expect(response.json()).resolves.toEqual({ items: [{ value: 'person-1', label: 'Ada Lovelace' }] })
      expect(hook.decide).toHaveBeenCalledWith('customers:customer_person_profile', expect.objectContaining({
        kind: 'principal',
        userId: 'actor',
        tenantId: 't1',
        effectiveOrganizationId: 'org',
        requiredFeatures: ['entities.definitions.view'],
      }))
      expect(mockQE.query).toHaveBeenCalledWith('customers:customer_person_profile', expect.objectContaining({
        tenantId: 't1',
        organizationId: 'org',
      }))
      expect(mockQE.query.mock.calls[0]?.[1]).not.toHaveProperty('omitAutomaticTenantOrgScope')
    })
  })
})
