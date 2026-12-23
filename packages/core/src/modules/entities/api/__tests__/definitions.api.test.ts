/** @jest-environment node */
import { DELETE, GET, POST } from '../definitions'
import { registerTranslationOverlayPlugin } from '@open-mercato/shared/lib/localization/overlay-plugin'
import { resolveLocaleFromRequest } from '@open-mercato/shared/lib/i18n/locale'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

const installCustomEntitiesFromModulesMock = jest.fn(async () => ({
  processed: 1,
  synchronized: 1,
  skipped: 0,
  fieldChanges: 1,
}))

const loadEntityFieldsetConfigsMock = jest.fn(async () => new Map())
const mockRbac = { userHasAllFeatures: jest.fn(), loadAcl: jest.fn() }
const mockResolveOrganizationScopeForRequest = jest.fn(async () => ({ tenantId: 'tenant-1', selectedId: 'org-1' }))

const mockEm = {
  find: jest.fn(),
  findOne: jest.fn(),
  create: jest.fn((_entity: unknown, data: unknown) => ({ ...(data as Record<string, unknown>) })),
  persist: jest.fn(),
  flush: jest.fn(async () => undefined),
}

const mockCache = {
  get: jest.fn(async () => null),
  set: jest.fn(async () => undefined),
}

const mockResolveContainerValue = jest.fn((key: string) => {
  if (key === 'em') return mockEm
  if (key === 'cache') return mockCache
  if (key === 'rbacService') return mockRbac
  return null
})

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: mockResolveContainerValue,
  }),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1', roles: ['admin'] }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScopeForRequest(...args),
}))

jest.mock('../../lib/fieldsets', () => ({
  loadEntityFieldsetConfigs: (...args: unknown[]) => loadEntityFieldsetConfigsMock(...args),
  CustomFieldsetDefinition: class {},
}))

jest.mock('../../lib/install-from-ce', () => ({
  installCustomEntitiesFromModules: (...args: unknown[]) => installCustomEntitiesFromModulesMock(...args),
}))

jest.mock('@open-mercato/core/modules/dictionaries/data/entities', () => ({
  DictionaryEntry: 'DictionaryEntry',
}))

jest.mock('@open-mercato/core/modules/currencies/data/entities', () => ({
  Currency: 'Currency',
}))

describe('entities/definitions API', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEm.find.mockResolvedValue([])
    mockEm.findOne.mockResolvedValue(null)
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin: false, features: ['*'], organizations: null })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({ tenantId: 'tenant-1', selectedId: 'org-1' })
  })

  it('denies reads with an explicit empty organization scope before EM, cache, or RBAC access', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: 'tenant-1',
      selectedId: 'org-1',
      filterIds: [],
      allowedIds: ['org-1'],
    })

    await expect(GET(
      new Request('http://x/api/entities/definitions?entityId=customers:customer_person'),
    )).rejects.toEqual(expect.objectContaining({ status: 403, body: { error: 'Forbidden' } }))

    expect(mockResolveContainerValue).not.toHaveBeenCalled()
    expect(mockEm.find).not.toHaveBeenCalled()
    expect(mockCache.get).not.toHaveBeenCalled()
    expect(mockRbac.loadAcl).not.toHaveBeenCalled()
  })

  it('denies mutations with an explicit empty allowed scope before EM, cache, or RBAC access', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: 'tenant-1',
      selectedId: 'org-1',
      filterIds: null,
      allowedIds: [],
    })

    await expect(POST(new Request('http://x/api/entities/definitions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        entityId: 'customers:customer_person',
        key: 'scope_probe',
        kind: 'text',
        configJson: { label: 'Scope probe' },
      }),
    }))).rejects.toEqual(expect.objectContaining({ status: 403, body: { error: 'Forbidden' } }))

    expect(mockResolveContainerValue).not.toHaveBeenCalled()
    expect(mockEm.findOne).not.toHaveBeenCalled()
    expect(mockCache.get).not.toHaveBeenCalled()
    expect(mockRbac.userHasAllFeatures).not.toHaveBeenCalled()
  })

  it('does not expose definitions when the caller lacks Data Designer and owning-module view access', async () => {
    mockRbac.userHasAllFeatures.mockResolvedValue(false)
    mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin: false, features: [], organizations: null })
    mockEm.find
      .mockResolvedValueOnce([{
        key: 'private_note',
        kind: 'text',
        entityId: 'customers:customer_person_profile',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        updatedAt: new Date(),
        configJson: { label: 'Private note' },
      }])
      .mockResolvedValueOnce([])

    const response = await GET(
      new Request('http://x/api/entities/definitions?entityId=customers:customer_person_profile'),
    )

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({ items: [] })
  })

  it('does not expose restricted custom-entity definitions to a coarse records reader', async () => {
    mockRbac.userHasAllFeatures.mockResolvedValue(false)
    mockRbac.loadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['entities.records.view'],
      organizations: null,
    })
    mockEm.find.mockResolvedValueOnce([{
      entityId: 'hr:salaries',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      isActive: true,
      accessRestricted: true,
    }])

    const response = await GET(
      new Request('http://x/api/entities/definitions?entityId=hr:salaries'),
    )

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      items: [],
      fieldsetsByEntity: {},
      entitySettings: {},
    })
  })

  it('synchronizes module-backed definitions for requested entities when the caller can manage definitions', async () => {
    const response = await GET(
      new Request('http://x/api/entities/definitions?entityId=customers:customer_interaction'),
    )

    expect(response.status).toBe(200)
    expect(installCustomEntitiesFromModulesMock).toHaveBeenCalledWith(
      mockEm,
      mockCache,
      expect.objectContaining({
        tenantIds: ['tenant-1'],
        entityIds: ['customers:customer_interaction'],
        includeGlobal: true,
        createOnly: true,
      }),
    )
  })

  it('includes defaultValue from configJson in the normalized response', async () => {
    // First em.find call returns active definitions, second returns tombstones (empty)
    mockEm.find
      .mockResolvedValueOnce([
        {
          key: 'status',
          kind: 'dictionary',
          entityId: 'customers:customer_person',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          updatedAt: new Date(),
          configJson: {
            label: 'Status',
            dictionaryId: 'dict-1',
            defaultValue: 'customer',
          },
        },
        {
          key: 'is_vip',
          kind: 'boolean',
          entityId: 'customers:customer_person',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          updatedAt: new Date(),
          configJson: {
            label: 'VIP',
            defaultValue: true,
          },
        },
        {
          key: 'notes',
          kind: 'text',
          entityId: 'customers:customer_person',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          updatedAt: new Date(),
          configJson: {
            label: 'Notes',
            // no defaultValue
          },
        },
      ])
      .mockResolvedValueOnce([]) // tombstones

    const response = await GET(
      new Request('http://x/api/entities/definitions?entityId=customers:customer_person'),
    )

    expect(response.status).toBe(200)
    const body = await response.json()
    const items = body.items as Array<Record<string, unknown>>
    const status = items.find((i) => i.key === 'status')
    const isVip = items.find((i) => i.key === 'is_vip')
    const notes = items.find((i) => i.key === 'notes')

    expect(status?.defaultValue).toBe('customer')
    expect(isVip?.defaultValue).toBe(true)
    expect(notes?.defaultValue).toBeUndefined()
  })

  describe('saved field translations', () => {
    const entityId = 'customers:customer_person_profile'
    const read = (locale: string) => GET(new Request(`http://x/api/entities/definitions?entityId=${entityId}`, {
      headers: { cookie: `locale=${locale}` },
    }))
    const cacheKeys = (mock: jest.Mock) => mock.mock.calls.map(([key]) => key)

    beforeEach(() => {
      mockEm.find.mockImplementation(async (_entity: unknown, where: { deletedAt?: unknown }) => where.deletedAt === null ? [{
        entityId, key: 'nickname', kind: 'text', tenantId: 'tenant-1', organizationId: 'org-1',
        updatedAt: new Date(), configJson: { label: 'Nickname' },
      }] : [])
    })
    afterEach(() => registerTranslationOverlayPlugin(null, null))

    it('returns the label for the requested language and caches each language separately', async () => {
      const overlay = jest.fn(async (items: Record<string, unknown>[], options: { locale: string }) =>
        items.map((item) => options.locale === 'pl' ? { ...item, label: 'Pseudonim', _locale: 'pl' } : item))
      registerTranslationOverlayPlugin(overlay, resolveLocaleFromRequest)

      const polish = await (await read('pl')).json()
      const english = await (await read('en')).json()

      expect(polish.items).toEqual([expect.objectContaining({ key: 'nickname', label: 'Pseudonim' })])
      expect(polish.items[0]).not.toHaveProperty('_locale')
      expect(english.items).toEqual([expect.objectContaining({ key: 'nickname', label: 'Nickname' })])
      expect(new Set(cacheKeys(mockCache.set)).size).toBe(2)
      expect(cacheKeys(mockCache.get)).toEqual(cacheKeys(mockCache.set))
    })

    it('still returns definitions, without caching them, when translations cannot be read', async () => {
      registerTranslationOverlayPlugin(jest.fn().mockRejectedValue(new Error('unavailable')), resolveLocaleFromRequest)

      const response = await read('pl')

      expect(response.status).toBe(200)
      expect((await response.json()).items).toEqual([expect.objectContaining({ label: 'Nickname' })])
      expect(mockCache.set).not.toHaveBeenCalled()
    })
  })

  it('exposes required address fields while preserving a configured validation message', async () => {
    const entityId = 'customers:customer_address'
    const common = { entityId, kind: 'text', tenantId: 'tenant-1', organizationId: 'org-1', updatedAt: new Date() }
    const required = { rule: 'required', message: 'Specify the bay' }
    mockEm.find.mockResolvedValueOnce([
      { ...common, key: 'memo', configJson: { required: true } },
      { ...common, key: 'bay', configJson: { required: true, validation: [required] } },
    ]).mockResolvedValueOnce([])

    const response = await GET(new Request(`http://x/api/entities/definitions?entityId=${entityId}`))
    expect(await response.json()).toMatchObject({ items: expect.arrayContaining([
      expect.objectContaining({ key: 'memo', validation: [{ rule: 'required', message: expect.any(String) }] }),
      expect.objectContaining({ key: 'bay', validation: [required] }),
    ]) })
  })

  it('exposes relation targets only for relation-kind fields', async () => {
    mockEm.find
      .mockResolvedValueOnce([
        {
          key: 'goods',
          kind: 'relation',
          entityId: 'custom:stock_in',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          updatedAt: new Date(),
          configJson: { label: 'Goods', relatedEntityId: 'custom:goods' },
        },
        {
          key: 'missing_target',
          kind: 'relation',
          entityId: 'custom:stock_in',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          updatedAt: new Date(),
          configJson: { label: 'Missing target', relatedEntityId: '  ' },
        },
        {
          key: 'notes',
          kind: 'text',
          entityId: 'custom:stock_in',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          updatedAt: new Date(),
          configJson: { label: 'Notes', relatedEntityId: 'custom:goods' },
        },
      ])
      .mockResolvedValueOnce([])

    const response = await GET(
      new Request('http://x/api/entities/definitions?entityId=custom:stock_in'),
    )

    expect(response.status).toBe(200)
    const items = (await response.json()).items as Array<Record<string, unknown>>
    expect(items.find((item) => item.key === 'goods')?.relatedEntityId).toBe('custom:goods')
    expect(items.find((item) => item.key === 'missing_target')?.relatedEntityId).toBeUndefined()
    expect(items.find((item) => item.key === 'notes')?.relatedEntityId).toBeUndefined()
  })

  it('passes phone defaultCountryIso2 from configJson into the normalized response (#62)', async () => {
    mockEm.find
      .mockResolvedValueOnce([
        {
          key: 'work_phone',
          kind: 'phone',
          entityId: 'customers:customer_person',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          updatedAt: new Date(),
          configJson: {
            label: 'Work phone',
            defaultCountryIso2: 'PL',
          },
        },
        {
          key: 'mobile_phone',
          kind: 'phone',
          entityId: 'customers:customer_person',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          updatedAt: new Date(),
          configJson: {
            label: 'Mobile phone',
            // no defaultCountryIso2 configured
          },
        },
      ])
      .mockResolvedValueOnce([]) // tombstones

    const response = await GET(
      new Request('http://x/api/entities/definitions?entityId=customers:customer_person'),
    )

    expect(response.status).toBe(200)
    const body = await response.json()
    const items = body.items as Array<Record<string, unknown>>
    const work = items.find((i) => i.key === 'work_phone')
    const mobile = items.find((i) => i.key === 'mobile_phone')

    expect(work?.kind).toBe('phone')
    expect(work?.defaultCountryIso2).toBe('PL')
    expect(mobile?.defaultCountryIso2).toBeUndefined()
  })

  it('hides inherited definitions that have a scoped tombstone', async () => {
    mockEm.find
      .mockResolvedValueOnce([
        {
          key: 'estimated_seats',
          kind: 'integer',
          entityId: 'customers:customer_person',
          tenantId: 'tenant-1',
          organizationId: null,
          updatedAt: new Date('2026-01-01T00:00:00.000Z'),
          configJson: { label: 'Estimated seats' },
        },
      ])
      .mockResolvedValueOnce([
        {
          key: 'estimated_seats',
          kind: 'integer',
          entityId: 'customers:customer_person',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          deletedAt: new Date('2026-06-26T00:00:00.000Z'),
          updatedAt: new Date('2026-06-26T00:00:00.000Z'),
          configJson: { label: 'Estimated seats' },
        },
      ])

    const response = await GET(
      new Request('http://x/api/entities/definitions?entityId=customers:customer_person'),
    )

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.items).toEqual([])
  })

  it('does not hide inherited definitions with another organization tombstone', async () => {
    mockEm.find
      .mockResolvedValueOnce([
        {
          key: 'estimated_seats',
          kind: 'integer',
          entityId: 'customers:customer_person',
          tenantId: 'tenant-1',
          organizationId: null,
          updatedAt: new Date('2026-01-01T00:00:00.000Z'),
          configJson: { label: 'Estimated seats' },
        },
      ])
      .mockResolvedValueOnce([
        {
          key: 'estimated_seats',
          kind: 'integer',
          entityId: 'customers:customer_person',
          tenantId: 'tenant-1',
          organizationId: 'org-2',
          deletedAt: new Date('2026-06-26T00:00:00.000Z'),
          updatedAt: new Date('2026-06-26T00:00:00.000Z'),
          configJson: { label: 'Estimated seats' },
        },
      ])

    const response = await GET(
      new Request('http://x/api/entities/definitions?entityId=customers:customer_person'),
    )

    expect(response.status).toBe(200)
    expect(mockEm.find.mock.calls[1][1].$and[1].$or).toEqual([
      { organizationId: 'org-1' },
      { organizationId: null },
    ])
    const body = await response.json()
    expect(body.items).toEqual([
      expect.objectContaining({
        key: 'estimated_seats',
        label: 'Estimated seats',
      }),
    ])
  })

  it('keeps public definition reads in the auth tenant when selected scope points at another tenant', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({ tenantId: 'tenant-2', selectedId: 'org-2' })
    mockEm.find
      .mockResolvedValueOnce([
        {
          key: 'implementation_complexity',
          kind: 'text',
          entityId: 'customers:customer_person',
          tenantId: 'tenant-1',
          organizationId: null,
          updatedAt: new Date('2026-01-01T00:00:00.000Z'),
          configJson: { label: 'Implementation complexity' },
        },
      ])
      .mockResolvedValueOnce([])

    const response = await GET(
      new Request('http://x/api/entities/definitions?entityId=customers:customer_person'),
    )

    expect(response.status).toBe(200)
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith('user-1', ['entities.definitions.manage'], {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
    expect(mockEm.find.mock.calls[0][1].$and[0].$or).toEqual([
      { tenantId: 'tenant-1' },
      { tenantId: null },
    ])
    expect(mockEm.find.mock.calls[0][1].$and[1].$or).toEqual([
      { organizationId: 'org-1' },
      { organizationId: null },
    ])
    const body = await response.json()
    expect(body.items).toEqual([
      expect.objectContaining({
        key: 'implementation_complexity',
        label: 'Implementation complexity',
      }),
    ])
  })

  it('does not synchronize module-backed definitions for callers without manage permission', async () => {
    mockRbac.userHasAllFeatures.mockResolvedValue(false)

    const response = await GET(
      new Request('http://x/api/entities/definitions?entityId=customers:customer_interaction'),
    )

    expect(response.status).toBe(200)
    expect(installCustomEntitiesFromModulesMock).not.toHaveBeenCalled()
  })
})

describe('entities/definitions POST — defaultValue validation', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockEm.findOne.mockResolvedValue(null)
    mockEm.find.mockResolvedValue([])
  })

  const makeRequest = (body: Record<string, unknown>) =>
    new Request('http://x/api/entities/definitions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

  it('rejects a string defaultValue on a boolean field', async () => {
    const response = await POST(
      makeRequest({
        entityId: 'customers:customer_person',
        key: 'is_vip',
        kind: 'boolean',
        configJson: { label: 'VIP', defaultValue: 'yes' },
      }),
    )
    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toContain('boolean')
  })

  it('rejects a string defaultValue on an integer field', async () => {
    const response = await POST(
      makeRequest({
        entityId: 'customers:customer_person',
        key: 'priority',
        kind: 'integer',
        configJson: { label: 'Priority', defaultValue: 'high' },
      }),
    )
    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toContain('integer')
  })

  it('rejects a select defaultValue that does not match configured options', async () => {
    const response = await POST(
      makeRequest({
        entityId: 'customers:customer_person',
        key: 'severity',
        kind: 'select',
        configJson: {
          label: 'Severity',
          options: ['low', 'medium', 'high'],
          defaultValue: 'critical',
        },
      }),
    )
    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toContain('options')
  })

  it('accepts a valid boolean defaultValue of false', async () => {
    const mockDef = { kind: 'boolean', configJson: {}, isActive: true, updatedAt: new Date() }
    mockEm.findOne.mockResolvedValue(mockDef)

    const response = await POST(
      makeRequest({
        entityId: 'customers:customer_person',
        key: 'newsletter_opt_in',
        kind: 'boolean',
        configJson: { label: 'Newsletter', defaultValue: false },
      }),
    )
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.ok).toBe(true)
  })

  it('rejects a dictionary defaultValue that does not match any entry', async () => {
    // findOne returns null for both the existing field def lookup AND the entry lookup
    mockEm.findOne.mockResolvedValue(null)

    const response = await POST(
      makeRequest({
        entityId: 'customers:customer_person',
        key: 'status',
        kind: 'dictionary',
        configJson: { label: 'Status', dictionaryId: 'a0000000-0000-4000-8000-000000000001', defaultValue: 'nonexistent_token' },
      }),
    )
    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toContain('does not match any entry')
  })

  it('accepts a dictionary defaultValue when the entry exists', async () => {
    // First findOne: existing field def (null = new), second: dictionary entry (found)
    mockEm.findOne
      .mockResolvedValueOnce(null) // no existing field def
      .mockResolvedValueOnce({ id: 'entry-1', value: 'customer', label: 'Customer' }) // dictionary entry found

    const response = await POST(
      makeRequest({
        entityId: 'customers:customer_person',
        key: 'status',
        kind: 'dictionary',
        configJson: { label: 'Status', dictionaryId: 'a0000000-0000-4000-8000-000000000001', defaultValue: 'customer' },
      }),
    )
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.ok).toBe(true)
  })

  it('rejects a currency defaultValue that does not match any currency', async () => {
    mockEm.findOne.mockResolvedValue(null)

    const response = await POST(
      makeRequest({
        entityId: 'customers:customer_person',
        key: 'preferred_currency',
        kind: 'currency',
        configJson: { label: 'Currency', defaultValue: 'FAKE' },
      }),
    )
    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toContain('does not match any available currency')
  })

  it('accepts a currency defaultValue when the currency exists', async () => {
    mockEm.findOne
      .mockResolvedValueOnce(null) // no existing field def
      .mockResolvedValueOnce({ id: 'cur-1', code: 'USD', name: 'US Dollar' }) // currency found

    const response = await POST(
      makeRequest({
        entityId: 'customers:customer_person',
        key: 'preferred_currency',
        kind: 'currency',
        configJson: { label: 'Currency', defaultValue: 'USD' },
      }),
    )
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.ok).toBe(true)
  })
})

describe('entities/definitions DELETE', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockEm.find.mockResolvedValue([])
    mockEm.findOne.mockResolvedValue(null)
  })

  const makeDeleteRequest = (body: Record<string, unknown>, version?: string) =>
    new Request('http://x/api/entities/definitions', {
      method: 'DELETE',
      headers: {
        'content-type': 'application/json',
        ...(version ? { [OPTIMISTIC_LOCK_HEADER_NAME]: version } : {}),
      },
      body: JSON.stringify(body),
    })

  it('rejects a stale schema version caused by a change to another field', async () => {
    const olderVersion = '2026-01-01T00:00:00.000Z'
    const newerVersion = '2026-01-02T00:00:00.000Z'
    mockEm.findOne
      .mockResolvedValueOnce({ id: 'unchanged-field', key: 'quantity', updatedAt: new Date(olderVersion) })
      .mockResolvedValueOnce({ updatedAt: new Date(newerVersion) })

    const response = await DELETE(makeDeleteRequest({
      entityId: 'example:inventory',
      key: 'quantity',
    }, olderVersion))

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({
      code: 'optimistic_lock_conflict',
      currentUpdatedAt: newerVersion,
      expectedUpdatedAt: olderVersion,
    })
    expect(mockEm.persist).not.toHaveBeenCalled()
  })

  it('returns the checked delete version without adopting a subsequent writer version', async () => {
    const expectedVersion = '2026-01-01T00:00:00.000Z'
    const definition = { id: 'deleted-field', key: 'quantity', updatedAt: new Date(expectedVersion) }
    mockEm.findOne
      .mockResolvedValueOnce(definition)
      .mockResolvedValueOnce({ updatedAt: new Date(expectedVersion) })
    mockEm.flush.mockImplementationOnce(async () => {
      definition.updatedAt = new Date('2026-12-01T00:00:00.000Z')
      mockEm.findOne.mockResolvedValue({ updatedAt: new Date('2099-01-01T00:00:00.000Z') })
    })

    const response = await DELETE(makeDeleteRequest({
      entityId: 'example:inventory',
      key: 'quantity',
    }, expectedVersion))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, version: definition.updatedAt.toISOString() })
    expect(mockEm.findOne).toHaveBeenCalledTimes(3)
  })

  it('creates a scoped tombstone when deleting an inherited definition', async () => {
    const inherited = {
      entityId: 'customers:customer_deal',
      key: 'estimated_seats',
      kind: 'integer',
      tenantId: 'tenant-1',
      organizationId: null,
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      configJson: { label: 'Estimated seats/licenses' },
    }
    mockEm.findOne.mockResolvedValueOnce(null)
    mockEm.find.mockResolvedValueOnce([inherited])

    const response = await DELETE(makeDeleteRequest({
      entityId: 'customers:customer_deal',
      key: 'estimated_seats',
    }))

    expect(response.status).toBe(200)
    expect(mockEm.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        entityId: 'customers:customer_deal',
        key: 'estimated_seats',
        kind: 'integer',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        isActive: false,
        deletedAt: expect.any(Date),
      }),
    )
    expect(mockEm.persist).toHaveBeenCalledWith(expect.objectContaining({
      key: 'estimated_seats',
      isActive: false,
      deletedAt: expect.any(Date),
    }))
    expect(mockEm.flush).toHaveBeenCalledTimes(1)
  })

  it('still returns 404 when neither scoped nor inherited definition exists', async () => {
    mockEm.findOne.mockResolvedValueOnce(null)
    mockEm.find.mockResolvedValueOnce([])

    const response = await DELETE(makeDeleteRequest({
      entityId: 'customers:customer_deal',
      key: 'missing_key',
    }))

    expect(response.status).toBe(404)
    expect(mockEm.create).not.toHaveBeenCalled()
    expect(mockEm.persist).not.toHaveBeenCalled()
  })
})
