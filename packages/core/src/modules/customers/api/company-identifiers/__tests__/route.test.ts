import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'
import { bindRouteFeatureContext, getRouteFeatureContext } from '@open-mercato/shared/lib/access/routeContext'
import type { RecordAccessMeta } from '@open-mercato/shared/lib/access/types'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { encryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import { BasicQueryEngine } from '@open-mercato/shared/lib/query/engine'
import { createCaptureDb } from '@open-mercato/shared/lib/testing/captureKysely'
import { asValue, createContainer } from 'awilix'
import { CustomerCompanyIdentifier, CustomerCompanyProfile, CustomerEntity } from '../../../data/entities'
import { COMPANY_IDENTIFIER_RESOURCE_KIND, requireCompanyIdentifierAccess, requireCompanyIdentifierScopeAccess } from '../../../lib/companyIdentifierAccess'
import { DELETE as deleteCompany, POST as createCompany, PUT as updateCompany } from '../../companies/route'
import { DELETE, GET, metadata, openApi, POST, PUT } from '../route'

const mockContainer = jest.fn()
const mockAuth = jest.fn()
const mockOrganization = jest.fn()
const mockFindOne = jest.fn()
const mockGuards = jest.fn().mockReturnValue([])

jest.mock('@open-mercato/shared/lib/crud/mutation-guard-store', () => ({
  getAllMutationGuardInstances: () => mockGuards(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: () => mockContainer() }))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: () => mockAuth() }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (options: unknown) => mockOrganization(options),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/encryption/find'),
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...args),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const companyEntityId = '33333333-3333-4333-8333-333333333333'
const id = '44444444-4444-4444-8444-444444444444'
const otherId = '55555555-5555-4555-8555-555555555555'
const parentOrganizationId = '66666666-6666-4666-8666-666666666666'
const siblingOrganizationId = '77777777-7777-4777-8777-777777777777'
const profileId = '88888888-8888-4888-8888-888888888888'
const updatedAt = '2026-12-05T00:00:00.000Z'
const auth = { sub: 'api_key:key', isApiKey: true, userId: 'owner', keyId: 'key', tenantId, orgId: organizationId }
const scope = { tenantId, organizationId }
const organizationScope = { tenantId, selectedId: organizationId, allowedIds: [organizationId], filterIds: [organizationId] }
const draft = { category: 'tax', type: 'gb_vat', country: 'GB', value: '00-123' }
const company = { ...scope, id: companyEntityId, kind: 'company', deletedAt: null }
const identifier = { ...scope, companyEntityId, id, ...draft, value: '00123', rawValue: '00-123', updatedAt, deletedAt: null }

function request(method: string, search = '', body?: unknown) {
  return new Request(`https://example.test/api/customers/company-identifiers${search}`, {
    method,
    headers: { 'content-type': 'application/json', [OPTIMISTIC_LOCK_HEADER_NAME]: updatedAt },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

function setup() {
  jest.clearAllMocks()
  mockAuth.mockResolvedValue(auth)
  mockOrganization.mockResolvedValue(organizationScope)
  const access = createRecordAccessFixture()
  const userHasAllFeatures = jest.fn().mockResolvedValue(true)
  const userHasAllFeaturesWithEntityManager = jest.fn().mockResolvedValue(true)
  const validateMutation = jest.fn().mockResolvedValue({ ok: true, shouldRunAfterSuccess: false })
  const execute = jest.fn().mockResolvedValue({ result: { id, updatedAt: new Date(updatedAt) }, logEntry: null })
  const query = jest.fn().mockResolvedValue({
    items: [{
      id, ...draft, value: identifier.value, company_entity_id: companyEntityId, raw_value: identifier.rawValue,
      normalization_version: 1, verified_at: null, verification_source: null, is_primary: true,
      updated_at: updatedAt, created_at: updatedAt, value_hash: 'private', tenant_id: tenantId,
    }],
    page: 1, pageSize: 20, total: 1, totalPages: 1,
  })
  const em = {} as EntityManager
  const container = createContainer()
  container.register({
    em: asValue(em),
    rbacService: asValue({ userHasAllFeatures, userHasAllFeaturesWithEntityManager, getGrantedFeatures: async () => ['customers.*'] }),
    crudMutationGuardService: asValue({ validateMutation, afterMutationSuccess: jest.fn() }),
    accessScopeFieldHook: asValue(access.fieldHook),
    accessScopeQueryHook: asValue(access.queryHook),
    commandBus: asValue({ execute }),
    queryEngine: asValue({ query }),
  })
  mockContainer.mockResolvedValue(container)
  mockFindOne.mockImplementation(async (_em, entity, where) => {
    if (where.tenantId !== tenantId || (where.organizationId !== undefined && where.organizationId !== organizationId && !where.organizationId?.$in?.includes(organizationId))) return null
    if (entity === CustomerEntity && where.kind === 'company' && where.id === companyEntityId && where.deletedAt === null) return company
    if (entity === CustomerCompanyProfile && where.entity === companyEntityId) return { ...scope, id: profileId }
    if (entity === CustomerCompanyIdentifier && where.id === id &&
      (!where.companyEntityId || where.companyEntityId === companyEntityId)) return identifier
    return null
  })
  const ctx = { container, auth, organizationScope, selectedOrganizationId: organizationId, organizationIds: [organizationId] }
  function restrictRecord(entityId: string, recordId: string | undefined, meta: RecordAccessMeta) {
    access.setFieldLevels(entityId, meta.fields ?? {})
    access.fieldHook.projectRows = async (target, _subject, rows) => rows.map((row) =>
      target === entityId && row.id === recordId ? { ...row, _access: meta } : row)
  }
  return { ctx, access, restrictRecord, userHasAllFeatures, userHasAllFeaturesWithEntityManager, validateMutation, execute, query, em }
}

describe('company identifier routes', () => {
  it('declares existing company permissions and documents all verbs', () => {
    expect(metadata.GET.requireFeatures).toEqual(['customers.companies.view'])
    for (const verb of ['POST', 'PUT', 'DELETE'] as const) {
      expect(metadata[verb]).toEqual({ requireAuth: true, requireFeatures: ['customers.companies.manage'] })
    }
    expect(Object.keys(openApi.methods ?? {})).toEqual(['GET', 'POST', 'PUT', 'DELETE'])
    expect(openApi.methods.GET?.query?.safeParse({}).success).toBe(false)
    expect(openApi.methods.DELETE?.query?.safeParse({ id }).success).toBe(true)
    expect(openApi.methods.DELETE?.query?.safeParse({}).success).toBe(false)
    expect(openApi.methods.DELETE?.requestBody).toBeUndefined()
  })

  it.each([`?companyEntityId=${companyEntityId}`, `?id=${id}`])('scopes %s and returns only public fields', async (search) => {
    const { query, userHasAllFeatures } = setup()
    const response = await GET(request('GET', search))
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect((await response.json()).items).toEqual([{
      id, companyEntityId, ...draft, value: '00123', rawValue: '00-123', isPrimary: true,
      normalizationVersion: 1, verifiedAt: null, verificationSource: null, updatedAt, createdAt: updatedAt,
    }])
    expect(query).toHaveBeenCalledWith('customers:customer_company_identifier', expect.objectContaining({
      tenantId, organizationIds: [organizationId], withDeleted: false,
      filters: {
        tenant_id: { $eq: tenantId }, organization_id: { $eq: organizationId },
        company_entity_id: { $eq: companyEntityId }, ...(search.startsWith('?id') ? { id: { $eq: id } } : {}),
      },
    }))
    expect(query.mock.calls[0][1].fields).not.toContain('value_hash')
    expect(userHasAllFeatures).toHaveBeenCalledWith('api_key:key', ['customers.companies.view'], scope)
  })

  it('serializes PostgreSQL timestamps to the same ISO versions returned by writes', async () => {
    const { query } = setup()
    query.mockResolvedValueOnce({
      items: [{
        ...identifier, created_at: '2026-12-05 00:00:00+00', updated_at: '2026-12-05 01:00:00.015+01',
        verified_at: '2026-12-05 00:10:00.295+00', verification_source: 'fixture',
      }],
      page: 1, pageSize: 20, total: 1, totalPages: 1,
    })
    const response = await GET(request('GET', `?id=${id}`))
    expect(await response.json()).toMatchObject({
      items: [{ createdAt: updatedAt, updatedAt: '2026-12-05T00:00:00.015Z', verifiedAt: '2026-12-05T00:10:00.295Z' }],
    })
  })

  it('prevents a full export and repeat requests never hit a shared list cache', async () => {
    const { query } = setup()
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await GET(request('GET', `?companyEntityId=${companyEntityId}&format=csv&exportScope=full`))
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('application/json')
      expect((await response.json()).items).toHaveLength(1)
    }
    expect(query).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['', 400],
    [`?id=${id}&companyEntityId=${otherId}`, 404],
    [`?id=${otherId}`, 404],
    [`?companyEntityId=${otherId}`, 404],
    [`?id=${id}&pageSize=101`, 400],
  ] as const)('rejects invalid or inaccessible read %s', async (queryString, status) => {
    const { query } = setup()
    expect((await GET(request('GET', queryString))).status).toBe(status)
    expect(query).not.toHaveBeenCalled()
  })

  it('dispatches validated command inputs and the actual factory resource kind', async () => {
    const { execute, validateMutation } = setup()
    const create = await POST(request('POST', '', { companyEntityId, ...draft }))
    expect(create.status).toBe(201)
    expect(await create.json()).toEqual({ id, updatedAt })
    const update = await PUT(request('PUT', '', { id, value: '00123' }))
    expect(update.status).toBe(200)
    expect(await update.json()).toEqual({ ok: true, updatedAt })
    const remove = await DELETE(request('DELETE', `?id=${id}`))
    expect(remove.status).toBe(200)
    expect(await remove.json()).toEqual({ ok: true })
    expect(execute.mock.calls.map(([command, options]) => [command, options.input])).toEqual([
      ['customers.company_identifiers.create', { ...draft, companyEntityId }],
      ['customers.company_identifiers.update', { id, value: '00123' }],
      ['customers.company_identifiers.delete', { id }],
    ])
    expect(validateMutation).toHaveBeenCalledTimes(2)
    for (const [guard] of validateMutation.mock.calls) {
      expect(guard).toMatchObject({ resourceKind: COMPANY_IDENTIFIER_RESOURCE_KIND, resourceId: id })
      expect(guard.requestHeaders.get(OPTIMISTIC_LOCK_HEADER_NAME)).toBe(updatedAt)
    }
  })

  it('rejects scope overrides, manual verification and ambiguous delete identifiers', async () => {
    const { execute } = setup()
    expect((await POST(request('POST', '', { ...draft, companyEntityId, tenantId }))).status).toBe(400)
    expect((await PUT(request('PUT', '', { id, verifiedAt: updatedAt }))).status).toBe(400)
    expect((await DELETE(request('DELETE', '', { id }))).status).toBe(400)
    expect((await DELETE(request('DELETE', `?id=${id}`, { id: otherId }))).status).toBe(400)
    expect(execute).not.toHaveBeenCalled()
  })

  it('refuses to serialize a ciphertext when decryption is unavailable', async () => {
    const { query } = setup()
    const ciphertext = encryptWithAesGcm(draft.value, generateDek()).value
    query.mockResolvedValueOnce({ items: [{ id, raw_value: ciphertext }], total: 1 })
    const response = await GET(request('GET', `?id=${id}`))
    expect(response.status).toBe(503)
    expect(await response.text()).not.toContain(ciphertext)
  })

  it('stops a stale write after access succeeds but before the command bus runs', async () => {
    const { execute, validateMutation } = setup()
    const body = { code: 'optimistic_lock_conflict', currentUpdatedAt: updatedAt }
    validateMutation.mockResolvedValue({ ok: false, status: 409, body })
    const response = await PUT(request('PUT', '', { id, value: '00-99' }))
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual(body)
    expect(execute).not.toHaveBeenCalled()
  })

  it('checks the actual tenant and organization when the selected scope changes', async () => {
    const { query, execute } = setup()
    mockOrganization.mockResolvedValueOnce({ ...organizationScope, tenantId: otherId })
    expect((await GET(request('GET', `?id=${id}`))).status).toBe(404)
    mockOrganization.mockResolvedValueOnce({ ...organizationScope, selectedId: otherId, filterIds: [otherId], allowedIds: [otherId] })
    expect((await DELETE(request('DELETE', `?id=${id}`))).status).toBe(404)
    expect(mockFindOne.mock.calls[0][2]).toEqual({ tenantId: otherId, organizationId, id, deletedAt: null })
    expect(mockFindOne.mock.calls[1][2]).toEqual({ tenantId, organizationId: otherId, id })
    expect(query).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it.each([false, true])('uses the owner instead of a default home, respecting an explicit selection (%s)', async (explicit) => {
    const { execute } = setup()
    const home = { tenantId, selectedId: otherId, filterIds: [otherId], allowedIds: null }
    const all = { tenantId, selectedId: null, filterIds: null, allowedIds: null }
    mockAuth.mockResolvedValue({ sub: 'user', tenantId, orgId: otherId, isSuperAdmin: true })
    mockOrganization.mockImplementation(async ({ selectedId }) => selectedId === otherId || explicit ? home : all)

    const result = await POST(request('POST', '', { companyEntityId, ...draft }))

    if (explicit) {
      expect(result.status).toBe(404)
      expect(execute).not.toHaveBeenCalled()
    } else {
      expect(mockOrganization).toHaveBeenCalledWith(expect.objectContaining({ selectedId: otherId }))
      expect(result.status).toBe(201)
      expect(execute.mock.calls[0][1].ctx).toMatchObject({
        selectedOrganizationId: organizationId, organizationIds: [organizationId],
        organizationScope: { selectedId: organizationId, filterIds: [organizationId] },
      })
    }
  })

  it('binds identifier drafts to their owner and preserves the selection used for existing company locks', async () => {
    const { execute } = setup()
    const allowedIds = [parentOrganizationId, organizationId]
    mockOrganization.mockResolvedValue({ tenantId, selectedId: parentOrganizationId, filterIds: allowedIds, allowedIds })
    const validate = jest.fn().mockResolvedValue({ ok: true, shouldRunAfterSuccess: true })
    const afterSuccess = jest.fn().mockResolvedValue(undefined)
    const guard = { id: 'test', targetEntity: '*', operations: ['create', 'update', 'delete'], validate, afterSuccess }
    mockGuards.mockReturnValueOnce([guard]).mockReturnValueOnce([guard]).mockReturnValueOnce([guard])
    const url = 'https://example.test/api/customers/companies'
    const headers = { 'content-type': 'application/json', [OPTIMISTIC_LOCK_HEADER_NAME]: updatedAt }
    const create = { displayName: 'Owner', organizationId, taxId: 'DE 007' }
    const update = { id: companyEntityId, organizationId, taxId: 'DE 008' }
    expect((await createCompany(new Request(url, { method: 'POST', headers, body: JSON.stringify(create) }))).status).toBe(201)
    expect((await updateCompany(new Request(url, { method: 'PUT', headers, body: JSON.stringify(update) }))).status).toBe(200)
    expect((await deleteCompany(new Request(`${url}?id=${companyEntityId}`, { method: 'DELETE', headers }))).status).toBe(200)
    for (const callback of [validate, afterSuccess]) {
      expect(callback.mock.calls.map(([entry]) => [entry.operation, entry.organizationId])).toEqual([
        ['create', organizationId], ['update', parentOrganizationId], ['delete', parentOrganizationId],
      ])
    }
    expect(execute.mock.calls[0][1].ctx).toMatchObject({
      selectedOrganizationId: organizationId, organizationIds: [organizationId],
      organizationScope: { selectedId: organizationId, filterIds: [organizationId], allowedIds },
    })
    for (const [, { ctx }] of execute.mock.calls.slice(1)) {
      expect(ctx.organizationScope).toMatchObject({ selectedId: parentOrganizationId, filterIds: allowedIds, allowedIds })
    }
  })

  it.each([parentOrganizationId, null])('checks the owner and keeps update and delete guards in the original lock scope with selection %s', async (selectedId) => {
    const { execute } = setup()
    const ids = [parentOrganizationId, organizationId]
    mockOrganization.mockResolvedValue({ tenantId, selectedId, filterIds: ids, allowedIds: ids })
    const validate = jest.fn().mockResolvedValue({ ok: true, shouldRunAfterSuccess: true })
    const afterSuccess = jest.fn().mockResolvedValue(undefined)
    const guard = { id: 'test', targetEntity: '*', operations: ['create', 'update', 'delete'], validate, afterSuccess }
    mockGuards.mockReturnValueOnce([guard]).mockReturnValueOnce([guard]).mockReturnValueOnce([guard])
    expect((await POST(request('POST', '', { companyEntityId, ...draft }))).status).toBe(201)
    expect((await PUT(request('PUT', '', { id, value: '00-99' }))).status).toBe(200)
    expect((await DELETE(request('DELETE', `?id=${id}`))).status).toBe(200)
    for (const callback of [validate, afterSuccess]) {
      expect(callback.mock.calls.map(([entry]) => [entry.operation, entry.organizationId])).toEqual([
        ['create', organizationId], ['update', selectedId], ['delete', selectedId],
      ])
    }
    expect(execute.mock.calls[0][1].ctx).toMatchObject({
      selectedOrganizationId: organizationId, organizationIds: [organizationId],
      organizationScope: { selectedId: organizationId, filterIds: [organizationId] },
    })
    for (const [, { ctx }] of execute.mock.calls.slice(1)) {
      expect(ctx.organizationScope).toMatchObject({ selectedId, filterIds: ids, allowedIds: ids })
    }
  })

  it('uses the allowed descendants of a selected parent and excludes siblings even when they are otherwise allowed', async () => {
    const { query, execute, access, userHasAllFeatures } = setup()
    const filterIds = [parentOrganizationId, organizationId]
    const allowedIds = [...filterIds, siblingOrganizationId]
    mockOrganization.mockResolvedValue({ tenantId, selectedId: parentOrganizationId, filterIds, allowedIds })
    access.setDecision('customers:customer_entity', { kind: 'unrestricted' })
    const read = request('GET', `?id=${id}`)
    bindRouteFeatureContext(read, { requireFeatures: metadata.GET.requireFeatures, effectiveOrganizationId: parentOrganizationId })
    expect((await GET(read)).status).toBe(200)
    expect(mockFindOne.mock.calls[0][2].organizationId).toEqual({ $in: filterIds })
    expect(mockFindOne.mock.calls[1][2].organizationId).toBe(organizationId)
    expect(access.decideCalls[0].subject).toMatchObject({ effectiveOrganizationId: organizationId })
    expect(userHasAllFeatures).toHaveBeenCalledWith(auth.sub, metadata.GET.requireFeatures, scope)
    expect(query.mock.calls[0][1].filters.organization_id).toEqual({ $eq: organizationId })
    expect((await PUT(request('PUT', '', { id, value: '00-99' }))).status).toBe(200)
    mockOrganization.mockResolvedValue({
      tenantId, selectedId: parentOrganizationId, filterIds: [parentOrganizationId, siblingOrganizationId], allowedIds,
    })
    expect((await GET(request('GET', `?id=${id}`))).status).toBe(404)
    expect((await DELETE(request('DELETE', `?id=${id}`))).status).toBe(404)
    expect(query).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it.each([`?companyEntityId=${companyEntityId}`, `?id=${id}`])(
    'uses the branch row terms and field projection for %s while HQ is selected', async (search) => {
      const { ctx, access } = setup()
      const ids = [parentOrganizationId, organizationId]
      mockOrganization.mockResolvedValue({ tenantId, selectedId: parentOrganizationId, filterIds: ids, allowedIds: ids })
      const entityId = 'customers:customer_company_identifier'
      access.setDecision(entityId, (subject) => {
        const category = subject.kind === 'principal' && subject.effectiveOrganizationId === organizationId ? 'tax' : 'registration'
        return { kind: 'terms', terms: [{ op: 'eq', column: 'category', value: category }], fingerprint: category }
      })
      access.setFieldLevels(entityId, { verificationSource: 'hidden' })
      const projectBranch = access.fieldHook.projectRows
      access.fieldHook.projectRows = async (entity, subject, rows) =>
        subject.kind === 'principal' && subject.effectiveOrganizationId === organizationId
          ? projectBranch(entity, subject, rows) : rows
      const tableName = 'customer_company_identifiers'
      const row = {
        id, ...draft, company_entity_id: companyEntityId, organization_id: organizationId, tenant_id: tenantId,
        value: identifier.value, raw_value: identifier.rawValue, is_primary: true, normalization_version: 1,
        verified_at: null, verification_source: 'branch-only', created_at: updatedAt, updated_at: updatedAt, deleted_at: null,
      }
      const capture = createCaptureDb({
        columns: { [tableName]: Object.keys(row) },
        rows: ({ sql }) => {
          if (!sql.includes(`from "${tableName}"`)) return
          if (sql.includes('__ra_root')) return [{ id }]
          return sql.includes('count(*)') ? [{ count: '1' }] : [row]
        },
      })
      const em = {
        getKysely: () => capture.db,
        getMetadata: () => ({ find: (name: string) => name === 'CustomerCompanyIdentifier' ? { tableName } : null }),
      } as unknown as EntityManager
      const engine = new BasicQueryEngine(em, undefined, undefined, () => access.queryHook, () => access.fieldHook)
      ctx.container.register({ em: asValue(em), queryEngine: asValue(engine) })
      const read = request('GET', search)
      const dispatcher = { requireFeatures: metadata.GET.requireFeatures, effectiveOrganizationId: parentOrganizationId, organizationAdjusted: true }
      bindRouteFeatureContext(read, dispatcher)
      const response = await GET(read)
      expect(response.status).toBe(200)
      const payload = await response.json()
      expect(payload).toMatchObject({ total: 1, items: [{ id, companyEntityId, value: identifier.value }] })
      expect(payload.items[0]).not.toHaveProperty('verificationSource')
      expect(openApi.methods.GET?.responses?.[0]?.schema?.safeParse(payload).success).toBe(true)
      expect(getRouteFeatureContext(read)).toEqual(dispatcher)
      const lookups = capture.queries.filter(({ sql }) => sql.includes(`from "${tableName}"`))
      expect(lookups.some(({ sql }) => sql.includes('count(*)'))).toBe(true)
      expect(lookups.some(({ sql }) => sql.includes('__ra_root'))).toBe(search.startsWith('?id='))
      for (const { parameters } of lookups) {
        expect(parameters).toContain('tax')
        expect(parameters).not.toContain('registration')
        expect(parameters).not.toContain(parentOrganizationId)
      }
      for (const { subject } of [...access.decideCalls, ...access.validateCalls, ...access.projectCalls]) {
        expect(subject).toMatchObject({ effectiveOrganizationId: organizationId, requiredFeatures: metadata.GET.requireFeatures })
      }
    },
  )

  it('documents field projection while retaining the two identifiers that establish row ownership', () => {
    const schema = openApi.methods.GET?.responses?.[0]?.schema
    const item = { id, companyEntityId, isPrimary: '••••', verifiedAt: '••••', _access: { fields: { verifiedAt: 'masked' } } }
    const page = { total: 1, totalPages: 1, items: [item] }
    expect(schema?.safeParse(page).success).toBe(true)
    expect(schema?.safeParse({ ...page, items: [{ ...item, companyEntityId: undefined }] }).success).toBe(false)
  })

  it.each(['customer_entity', 'customer_company_identifier', 'customer_company_profile'])(
    'checks %s before an optimistic conflict could disclose a record', async (entity) => {
      const { access, execute, validateMutation, query } = setup()
      access.setDecision(`customers:${entity}`, { kind: 'deny', reason: 'fixture' })
      validateMutation.mockResolvedValue({ ok: false, status: 409, body: { currentUpdatedAt: updatedAt } })
      const results = [
        await GET(request('GET', `?id=${id}`)),
        await POST(request('POST', '', { ...draft, companyEntityId })),
        await PUT(request('PUT', '', { id, value: '00123' })),
        await DELETE(request('DELETE', `?id=${id}`)),
      ]
      for (const response of results) {
        expect(response.status).toBe(404)
        expect(await response.json()).toEqual({ error: 'customers.identifiers.errors.notFound' })
      }
      expect(validateMutation).not.toHaveBeenCalled()
      expect(execute).not.toHaveBeenCalled()
      expect(query).not.toHaveBeenCalled()
    },
  )

  it.each([
    ['customer_company_profile', 'taxId'], ['customer_company_profile', 'tax_id'],
    ['customer_entity', 'tax_id'], ['customer_company_identifier', 'rawValue'],
  ])('honors masked %s.%s on read and write', async (entity, field) => {
    const { access, query, validateMutation } = setup()
    access.setFieldLevels(`customers:${entity}`, { [field]: 'masked' })
    expect((await GET(request('GET', `?id=${id}`))).status).toBe(404)
    expect((await DELETE(request('DELETE', `?id=${id}`))).status).toBe(404)
    expect(query).not.toHaveBeenCalled()
    expect(validateMutation).not.toHaveBeenCalled()
  })

  it.each([
    ['customer_entity', companyEntityId, { canEdit: false }],
    ['customer_entity', companyEntityId, { fields: { tax_id: 'read_only' } }],
    ['customer_company_profile', profileId, { canEdit: false }],
    ['customer_company_profile', profileId, { fields: { taxId: 'read_only' } }],
    ['customer_company_identifier', id, { canEdit: false }],
    ['customer_company_identifier', id, { fields: { raw_value: 'read_only' } }],
    ['customer_company_identifier', id, { fields: { country: 'read_only' } }],
  ] as const)('respects %s read-only metadata before optimistic guards', async (entity, recordId, meta) => {
    const { restrictRecord, execute, validateMutation } = setup()
    restrictRecord(`customers:${entity}`, recordId, meta)
    const read = await GET(request('GET', `?id=${id}`))
    expect(read.status).toBe(200)
    if (recordId === id) expect((await read.json()).items[0]._access).toEqual(meta)
    else expect((await POST(request('POST', '', { companyEntityId, ...draft }))).status).toBe(403)
    expect((await PUT(request('PUT', '', { id, value: '00-99' }))).status).toBe(403)
    expect((await DELETE(request('DELETE', `?id=${id}`))).status).toBe(403)
    expect(validateMutation).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('checks field restrictions for new identifiers including those submitted during company creation', async () => {
    const { ctx, restrictRecord, execute } = setup()
    restrictRecord('customers:customer_company_identifier', undefined, { fields: { value: 'read_only' } })
    expect((await POST(request('POST', '', { companyEntityId, ...draft }))).status).toBe(403)
    await expect(requireCompanyIdentifierScopeAccess(ctx, scope)).rejects.toMatchObject({ status: 403 })
    expect(execute).not.toHaveBeenCalled()
  })

  it('locks the real parent and refreshes the scoped child under that lock for replay', async () => {
    const { em, ctx, userHasAllFeatures, userHasAllFeaturesWithEntityManager } = setup()
    const target = await requireCompanyIdentifierAccess(em, ctx, { id, includeDeleted: true, lockParent: true })
    expect(userHasAllFeatures).not.toHaveBeenCalled()
    expect(userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(em, auth.sub, metadata.PUT.requireFeatures, scope)
    expect(target.identifier).toBe(identifier)
    expect(mockFindOne.mock.calls[0][2]).toEqual({ ...scope, id })
    const lock = { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }
    expect(mockFindOne.mock.calls[1]).toEqual([em, CustomerEntity,
      { ...scope, id: companyEntityId, kind: 'company', deletedAt: null },
      { ...lock, fields: ['id', 'tenantId', 'organizationId', 'updatedAt', 'kind'] }, scope])
    expect(mockFindOne.mock.calls[2]).toEqual([em, CustomerCompanyIdentifier, { ...scope, companyEntityId, id }, lock, scope])
  })
})
