import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { encryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import { asValue, createContainer } from 'awilix'
import { CustomerCompanyIdentifier, CustomerEntity } from '../../../data/entities'
import { COMPANY_IDENTIFIER_RESOURCE_KIND, requireCompanyIdentifierAccess } from '../../../lib/companyIdentifierAccess'
import { DELETE, GET, metadata, openApi, POST, PUT } from '../route'

const mockContainer = jest.fn()
const mockAuth = jest.fn()
const mockOrganization = jest.fn()
const mockFindOne = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: () => mockContainer() }))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: () => mockAuth() }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: () => mockOrganization(),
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
    rbacService: asValue({ userHasAllFeatures, getGrantedFeatures: async () => ['customers.*'] }),
    crudMutationGuardService: asValue({ validateMutation, afterMutationSuccess: jest.fn() }),
    accessScopeFieldHook: asValue(access.fieldHook),
    accessScopeQueryHook: asValue(access.queryHook),
    commandBus: asValue({ execute }),
    queryEngine: asValue({ query }),
  })
  mockContainer.mockResolvedValue(container)
  mockFindOne.mockImplementation(async (_em, entity, where) => {
    if (where.tenantId !== tenantId || where.organizationId !== organizationId) return null
    if (entity === CustomerEntity && where.kind === 'company' && where.id === companyEntityId && where.deletedAt === null) return company
    if (entity === CustomerCompanyIdentifier && where.id === id &&
      (!where.companyEntityId || where.companyEntityId === companyEntityId)) return identifier
    return null
  })
  const ctx = { container, auth, organizationScope, selectedOrganizationId: organizationId, organizationIds: [organizationId] }
  return { ctx, access, userHasAllFeatures, validateMutation, execute, query, em }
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
    expect(mockFindOne.mock.calls[1][2]).toEqual({ tenantId, organizationId: otherId, id, deletedAt: null })
    expect(query).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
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

  it('locks the real parent and refreshes the scoped child under that lock for replay', async () => {
    const { em, ctx } = setup()
    const target = await requireCompanyIdentifierAccess(em, ctx, { id, includeDeleted: true, lockParent: true })
    expect(target.identifier).toBe(identifier)
    expect(mockFindOne.mock.calls[0][2]).toEqual({ ...scope, id })
    const lock = { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }
    expect(mockFindOne.mock.calls[1]).toEqual([em, CustomerEntity,
      { ...scope, id: companyEntityId, kind: 'company', deletedAt: null },
      { ...lock, fields: ['id', 'tenantId', 'organizationId', 'updatedAt'] }, scope])
    expect(mockFindOne.mock.calls[2]).toEqual([em, CustomerCompanyIdentifier, { ...scope, companyEntityId, id }, lock, scope])
  })
})
