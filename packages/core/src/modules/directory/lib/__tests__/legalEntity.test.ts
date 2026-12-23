import {
  createLegalEntityService,
  legalEntityCacheKey,
  LEGAL_ENTITY_CONFIG_KEY,
  LEGAL_ENTITY_CONFIG_MODULE,
} from '../legalEntity'

jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: jest.fn((_: unknown, fn: () => unknown) => fn()),
}))

type StoredRow = {
  moduleId: string
  name: string
  tenantId: string | null
  valueJson: unknown
  updatedAt: Date
}

function createHarness(initialRows: StoredRow[] = []) {
  const rows = [...initialRows]
  const cacheStore = new Map<string, unknown>()
  const cache = {
    get: jest.fn(async (key: string) => cacheStore.get(key) ?? null),
    set: jest.fn(async (key: string, value: unknown) => {
      cacheStore.set(key, value)
    }),
    delete: jest.fn(async (key: string) => {
      cacheStore.delete(key)
    }),
  }

  const repo = {
    findOne: jest.fn(async (where: { moduleId: string; name: string; tenantId: string | null }) =>
      rows.find(
        (r) => r.moduleId === where.moduleId && r.name === where.name && r.tenantId === where.tenantId,
      ) ?? null,
    ),
    create: jest.fn((data: StoredRow) => data),
  }

  const em = {
    getRepository: jest.fn(() => repo),
    persist: jest.fn((row: StoredRow) => {
      rows.push(row)
    }),
    flush: jest.fn(async () => undefined),
  }

  const moduleConfigService = {
    setValue: jest.fn(async (moduleId: string, name: string, value: unknown, scope?: { tenantId?: string | null }) => {
      const tenantId = scope?.tenantId ?? null
      const now = new Date('2026-12-12T10:00:00.000Z')
      const existing = rows.find((r) => r.moduleId === moduleId && r.name === name && r.tenantId === tenantId)
      if (existing) {
        existing.valueJson = value
        existing.updatedAt = now
      } else {
        rows.push({ moduleId, name, tenantId, valueJson: value, updatedAt: now })
      }
      return { updatedAt: now.toISOString() }
    }),
    invalidate: jest.fn(async () => undefined),
  }

  const services: Record<string, unknown> = {
    em,
    cache,
    moduleConfigService,
  }
  const container = {
    hasRegistration: jest.fn((key: string) => key in services),
    resolve: jest.fn((key: string) => {
      if (!(key in services)) throw new Error(`Missing ${key}`)
      return services[key]
    }),
  } as any

  return { container, em, repo, cache, cacheStore, moduleConfigService, rows }
}

describe('LegalEntityService', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111'

  it('returns source "none" for an unconfigured tenant even while an instance row exists (no inheritance)', async () => {
    const harness = createHarness([
      {
        moduleId: LEGAL_ENTITY_CONFIG_MODULE,
        name: LEGAL_ENTITY_CONFIG_KEY,
        tenantId: null,
        valueJson: { name: 'Platform Operator LLC', email: 'privacy@platform.example' },
        updatedAt: new Date('2026-12-01T00:00:00.000Z'),
      },
    ])

    const service = createLegalEntityService(harness.container)
    const tenantResult = await service.resolve({ scope: { tenantId } })
    expect(tenantResult).toEqual({
      identity: null,
      source: 'none',
      updatedAt: null,
    })

    const instanceResult = await service.resolve({ scope: { tenantId: null } })
    expect(instanceResult).toEqual({
      identity: { name: 'Platform Operator LLC', email: 'privacy@platform.example' },
      source: 'instance',
      updatedAt: '2026-12-01T00:00:00.000Z',
    })
  })

  it('resolves tenant identity when configured for that tenant', async () => {
    const harness = createHarness([
      {
        moduleId: LEGAL_ENTITY_CONFIG_MODULE,
        name: LEGAL_ENTITY_CONFIG_KEY,
        tenantId,
        valueJson: { name: 'Tenant Corp', address: '123 Main St' },
        updatedAt: new Date('2026-12-05T12:00:00.000Z'),
      },
    ])

    const service = createLegalEntityService(harness.container)
    const result = await service.resolve({ scope: { tenantId } })
    expect(result).toEqual({
      identity: { name: 'Tenant Corp', address: '123 Main St' },
      source: 'tenant',
      updatedAt: '2026-12-05T12:00:00.000Z',
    })
  })

  it('fails open to source "none" when the database query throws', async () => {
    const harness = createHarness()
    harness.repo.findOne.mockRejectedValueOnce(new Error('db unavailable'))

    const service = createLegalEntityService(harness.container)
    const result = await service.resolve({ scope: { tenantId } })
    expect(result).toEqual({ identity: null, source: 'none', updatedAt: null })
  })

  it('invalidates both moduleConfigService and own cache on save so read-after-write sees the new value', async () => {
    const harness = createHarness([
      {
        moduleId: LEGAL_ENTITY_CONFIG_MODULE,
        name: LEGAL_ENTITY_CONFIG_KEY,
        tenantId,
        valueJson: { name: 'Old Corp' },
        updatedAt: new Date('2026-12-01T00:00:00.000Z'),
      },
    ])

    const service = createLegalEntityService(harness.container)
    const before = await service.resolve({ scope: { tenantId } })
    expect(before.identity?.name).toBe('Old Corp')
    expect(harness.cacheStore.has(legalEntityCacheKey(tenantId))).toBe(true)

    await service.save({
      scope: { tenantId },
      identity: { name: 'Updated Corp', email: 'legal@updated.example' },
    })

    expect(harness.moduleConfigService.setValue).toHaveBeenCalledWith(
      LEGAL_ENTITY_CONFIG_MODULE,
      LEGAL_ENTITY_CONFIG_KEY,
      { name: 'Updated Corp', email: 'legal@updated.example' },
      { tenantId },
    )
    expect(harness.cache.delete).toHaveBeenCalledWith(legalEntityCacheKey(tenantId))
    expect(harness.moduleConfigService.invalidate).toHaveBeenCalledWith(
      LEGAL_ENTITY_CONFIG_MODULE,
      LEGAL_ENTITY_CONFIG_KEY,
      { tenantId },
    )

    const after = await service.resolve({ scope: { tenantId } })
    expect(after.identity).toEqual({ name: 'Updated Corp', email: 'legal@updated.example' })
  })
})
