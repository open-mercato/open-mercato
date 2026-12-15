import { IsolationLevel } from '@mikro-orm/core'
import { createRecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'
import { asValue, createContainer } from 'awilix'
import {
  DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler,
  type CompiledQuery, type DatabaseConnection,
} from 'kysely'
import { CustomerCompanyIdentifier, CustomerEntity } from '../../../../data/entities'
import { companyIdentifierHashCandidates } from '../../../../lib/companyIdentifierLookup'
import { metadata, POST } from '../route'

const mockContainer = jest.fn()
const mockAuth = jest.fn()
const mockOrganization = jest.fn()
const mockFind = jest.fn()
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
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...args),
  findWithDecryption: (...args: unknown[]) => mockFind(...args),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const companyEntityId = '33333333-3333-4333-8333-333333333333'
const scope = { tenantId, organizationId }
const auth = { sub: 'api_key:key', isApiKey: true, userId: 'owner', keyId: 'key', tenantId, orgId: organizationId }
const organizationScope = { tenantId, selectedId: organizationId, allowedIds: [organizationId], filterIds: [organizationId] }
const draft = { category: 'tax', type: 'custom:registration', country: 'GB', value: '00 a-123' }
const normalized = '00a-123'

function request(body: unknown = draft) {
  return new Request('https://example.test/api/customers/company-identifiers/duplicates', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
}

function candidates(size: number, start = 0) {
  return Array.from({ length: size }, (_, index) => ({
    id: `identifier-${start + index}`, company_entity_id: `company-${start + index}`, missing_hash: true,
  }))
}

function setup(keyed = false) {
  jest.clearAllMocks()
  jest.replaceProperty(process, 'env', {
    ...process.env,
    LOOKUP_HASH_PEPPER: keyed ? 'test-current' : '',
    LOOKUP_HASH_OLD_PEPPER: keyed ? 'test-previous' : '',
    TENANT_DATA_ENCRYPTION_KEY: '',
    TENANT_DATA_ENCRYPTION_FALLBACK_KEY: '',
  })
  mockAuth.mockResolvedValue(auth)
  mockOrganization.mockResolvedValue(organizationScope)
  const access = createRecordAccessFixture()
  const userHasAllFeatures = jest.fn().mockResolvedValue(true)
  const executeQuery = jest.fn<Promise<{ rows: ReturnType<typeof candidates> }>, [CompiledQuery]>()
    .mockResolvedValue({ rows: [] })
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery }) as unknown as DatabaseConnection
  const database = new Kysely({
    dialect: {
      createDriver: () => driver, createAdapter: () => new PostgresAdapter(),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createIntrospector: (instance) => new PostgresIntrospector(instance),
    },
  })
  const tx = { getKysely: () => database }
  const transactional = jest.fn((callback) => callback(tx))
  const container = createContainer()
  container.register({
    em: asValue({ fork: () => ({ transactional }) }),
    rbacService: asValue({ userHasAllFeatures }),
    accessScopeFieldHook: asValue(access.fieldHook),
    accessScopeQueryHook: asValue(access.queryHook),
  })
  mockContainer.mockResolvedValue(container)
  mockFindOne.mockResolvedValue({ id: companyEntityId, ...scope })
  const values = new Map<string, string>()
  mockFind.mockImplementation(async (_em, entity, where) => where.id.$in.map((id: string) => {
    if (entity === CustomerEntity) return { id, ...scope, displayName: `Name ${id}`, primaryEmail: 'private' }
    return {
      id, ...scope, ...draft, companyEntityId: id.replace('identifier', 'company'),
      value: values.get(id) ?? normalized, rawValue: draft.value, valueHash: 'private',
    }
  }))
  return { access, executeQuery, userHasAllFeatures, transactional, tx, values }
}

afterEach(() => jest.restoreAllMocks())

describe('private identifier preview', () => {
  it('uses a single container, authorizes the API key and checks keyed and legacy rows in the parent scope', async () => {
    const { userHasAllFeatures, executeQuery, transactional, tx } = setup(true)
    const rows = candidates(2)
    rows[0].missing_hash = false
    executeQuery.mockResolvedValue({ rows })
    const response = await POST(request({ ...draft, companyEntityId }))
    expect(metadata.POST.requireFeatures).toEqual(['customers.companies.view', 'customers.companies.manage'])
    expect(userHasAllFeatures).toHaveBeenCalledWith(auth.sub, metadata.POST.requireFeatures, scope)
    expect(mockContainer).toHaveBeenCalledTimes(1)
    expect(transactional).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: IsolationLevel.REPEATABLE_READ, readOnly: true,
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(await response.json()).toEqual({ matches: [
      { companyEntityId: 'company-0', displayName: 'Name company-0' },
      { companyEntityId: 'company-1', displayName: 'Name company-1' },
    ], truncated: false })
    const [{ sql, parameters }] = executeQuery.mock.calls[0]
    expect(sql).toContain('identifier.value_hash = any(')
    expect(sql).toContain('or identifier.value_hash is null')
    expect(sql).toContain('company.id <>')
    expect(sql).toContain('company.tenant_id = identifier.tenant_id')
    expect(sql).toContain('company.organization_id = identifier.organization_id')
    expect(sql).toContain('identifier.deleted_at is null')
    expect(sql).toContain("company.kind = 'company' and company.deleted_at is null")
    const hashes = companyIdentifierHashCandidates(normalized, organizationId)
    expect(hashes.length).toBe(2)
    expect(hashes.every((hash) => hash.startsWith('v2:'))).toBe(true)
    expect(parameters).toEqual([tenantId, organizationId, draft.category, draft.type, draft.country, companyEntityId, hashes, 101])
    expect(JSON.stringify({ sql, parameters })).not.toContain(draft.value)
    expect(JSON.stringify({ sql, parameters })).not.toContain(normalized)
    expect(mockFind).toHaveBeenCalledWith(tx, CustomerCompanyIdentifier,
      { ...scope, deletedAt: null, id: { $in: ['identifier-0', 'identifier-1'] } }, expect.anything(), scope)
    expect(mockFind).toHaveBeenCalledWith(tx, CustomerEntity,
      { ...scope, kind: 'company', deletedAt: null, id: { $in: ['company-0', 'company-1'] } }, expect.anything(), scope)
  })

  it('applies all record predicates before ordering or taking the first 101 authorized rows', async () => {
    const { access, executeQuery } = setup()
    for (const entity of ['customer_entity', 'customer_company_identifier', 'customer_company_profile']) {
      access.setDecision(`customers:${entity}`, {
        kind: 'terms', terms: [{ op: 'eq', column: 'id', value: entity }], fingerprint: entity,
      })
    }
    const response = await POST(request())
    expect(await response.json()).toEqual({ matches: [], truncated: false })
    const [{ sql, parameters }] = executeQuery.mock.calls[0]
    const beforeLimit = sql.slice(0, sql.indexOf('order by'))
    for (const alias of ['company', 'identifier', 'profile']) expect(beforeLimit).toContain(`"${alias}"."id" =`)
    expect(beforeLimit).toContain('profile.organization_id = company.organization_id')
    expect(beforeLimit).toContain('profile.tenant_id = company.tenant_id')
    expect(parameters.slice(-4)).toEqual(['customer_entity', 'customer_company_identifier', 'customer_company_profile', 101])
    expect(sql).not.toContain('value_hash = any')
    expect(mockFind).not.toHaveBeenCalled()
  })

  it.each([false, true])('compares case-sensitive decrypted values and advances a bounded cursor (keyed %s)', async (keyed) => {
    const { executeQuery, values } = setup(keyed)
    for (const row of candidates(100)) values.set(row.id, normalized.toUpperCase())
    executeQuery.mockResolvedValueOnce({ rows: candidates(101) }).mockResolvedValueOnce({ rows: candidates(1, 100) })
    const response = await POST(request())
    expect(await response.json()).toEqual({
      matches: [{ companyEntityId: 'company-100', displayName: 'Name company-100' }], truncated: false,
    })
    const [{ sql, parameters }] = executeQuery.mock.calls[1]
    expect(sql).not.toContain('offset')
    expect(parameters.slice(keyed ? -3 : -2)).toEqual(keyed ? [true, 'identifier-99', 101] : ['identifier-99', 101])
  })

  it('caps unique matches, hiding the number of further rows', async () => {
    const { executeQuery } = setup()
    const rows = candidates(25)
    executeQuery.mockResolvedValueOnce({ rows: [rows[0], ...rows] })
    const response = await POST(request())
    const payload = await response.json()
    expect(payload).toEqual({ matches: candidates(20).map((row) => ({
      companyEntityId: row.company_entity_id, displayName: `Name ${row.company_entity_id}`,
    })), truncated: true })
    expect(executeQuery).toHaveBeenCalledTimes(1)
  })

  it('reports an incomplete scan at the authorized candidate bound', async () => {
    const { executeQuery, values } = setup()
    for (let start = 0; start < 1000; start += 100) {
      const rows = candidates(101, start)
      for (const row of rows) values.set(row.id, 'different')
      executeQuery.mockResolvedValueOnce({ rows })
    }
    expect(await (await POST(request())).json()).toEqual({ matches: [], truncated: true })
    expect(executeQuery).toHaveBeenCalledTimes(10)
  })

  it('does not silently preview the home organization under all organizations', async () => {
    const { executeQuery } = setup()
    mockOrganization.mockResolvedValue({ tenantId, selectedId: null, filterIds: null, allowedIds: null })
    const response = await POST(request())
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'customers.identifiers.errors.organization' })
    expect(executeQuery).not.toHaveBeenCalled()
  })

  it('rejects unknown parents, hidden VAT fields and unauthorized callers before candidate lookup', async () => {
    const { executeQuery, access, userHasAllFeatures } = setup()
    mockFindOne.mockResolvedValueOnce(null)
    expect((await POST(request({ ...draft, companyEntityId }))).status).toBe(404)
    userHasAllFeatures.mockResolvedValueOnce(false)
    expect((await POST(request())).status).toBe(403)
    access.setFieldLevels('customers:customer_company_profile', { taxId: 'hidden' })
    expect((await POST(request())).status).toBe(404)
    mockAuth.mockResolvedValueOnce(null)
    expect((await POST(request())).status).toBe(401)
    expect(executeQuery).not.toHaveBeenCalled()
  })

  it('keeps strict and descriptor errors private without forwarding user-entered values', async () => {
    const { executeQuery } = setup()
    const invalid = await POST(request({ ...draft, organizationId }))
    expect(invalid.status).toBe(400)
    expect(await invalid.text()).not.toContain(draft.value)
    const incompatible = await POST(request({ ...draft, type: 'us_ein' }))
    expect(incompatible.status).toBe(422)
    expect(incompatible.headers.get('cache-control')).toBe('private, no-store')
    expect((await incompatible.json()).fieldErrors).toEqual({ country: 'customers.identifiers.errors.country' })
    expect(executeQuery).not.toHaveBeenCalled()
  })
})
