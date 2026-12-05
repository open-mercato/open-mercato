import {
  normalizeColumnName,
  resetCiphertextLikeWarnCache,
  warnOnCiphertextEqualityFilter,
  warnOnCiphertextLikeFallback,
  warnOnQueryCiphertextEqualityFilters,
} from '../ciphertext-search-warning'
import { normalizeFilters, partitionFilters, resolveJoins } from '../join-utils'
import { createLogger } from '../../logger'
import { TenantDataEncryptionService } from '../../encryption/tenantDataEncryptionService'

jest.mock('../../logger', () => {
  const warn = jest.fn()
  const debug = jest.fn()
  const child = jest.fn(() => ({ warn, debug }))
  return { createLogger: jest.fn(() => ({ child })), __warn: warn, __debug: debug }
})

const loggerModule = jest.requireMock('../../logger') as { __warn: jest.Mock; __debug: jest.Mock }

function createService(encryptedFields: string[], overrides: Record<string, unknown> = {}) {
  return {
    isEnabled: () => true,
    getEncryptedFieldNames: jest.fn(async () => encryptedFields),
    ...overrides,
  }
}

describe('warnOnCiphertextLikeFallback', () => {
  beforeEach(() => {
    resetCiphertextLikeWarnCache()
    loggerModule.__warn.mockClear()
    loggerModule.__debug.mockClear()
  })

  it('warns when the filtered column is covered by an encryption map', async () => {
    const service = createService(['email', 'display_name'])
    await warnOnCiphertextLikeFallback({
      entity: 'customers:customer_entity',
      fields: ['display_name'],
      tenantId: 'tenant-1',
      reason: 'no-search-tokens',
      service,
    })

    expect(loggerModule.__warn).toHaveBeenCalledTimes(1)
    const [message, payload] = loggerModule.__warn.mock.calls[0]
    expect(message).toBe('Text search filter cannot match an encrypted column')
    expect(payload).toMatchObject({
      entity: 'customers:customer_entity',
      field: 'display_name',
      reason: 'no-search-tokens',
    })
  })

  it('stays quiet for columns outside the encryption map', async () => {
    await warnOnCiphertextLikeFallback({
      entity: 'currencies:currency',
      fields: ['code', 'symbol'],
      tenantId: 'tenant-1',
      reason: 'no-search-tokens',
      service: createService(['unrelated']),
    })
    expect(loggerModule.__warn).not.toHaveBeenCalled()
  })

  it('does not cache a non-encrypted lookup as already warned', async () => {
    await warnOnCiphertextLikeFallback({
      entity: 'auth:user', fields: ['email'], tenantId: 'tenant-1', reason: 'no-search-tokens', service: createService([]),
    })
    await warnOnCiphertextLikeFallback({
      entity: 'auth:user', fields: ['email'], tenantId: 'tenant-1', reason: 'no-search-tokens', service: createService(['email']),
    })
    expect(loggerModule.__warn).toHaveBeenCalledTimes(1)
  })

  it('matches camelCase filter fields against snake_case map entries', async () => {
    await warnOnCiphertextLikeFallback({
      entity: 'checkout:checkout_transaction',
      fields: ['firstName'],
      tenantId: null,
      reason: 'no-search-tokens',
      service: createService(['first_name']),
    })
    expect(loggerModule.__warn).toHaveBeenCalledTimes(1)
    expect(loggerModule.__warn.mock.calls[0][1]).toMatchObject({ field: 'first_name' })
  })

  it('warns once per entity, tenant and field', async () => {
    const service = createService(['email'])
    const params = {
      entity: 'auth:user',
      fields: ['email'],
      tenantId: 'tenant-1',
      reason: 'no-search-tokens' as const,
      service,
    }
    await warnOnCiphertextLikeFallback(params)
    await warnOnCiphertextLikeFallback(params)
    await warnOnCiphertextLikeFallback(params)

    expect(loggerModule.__warn).toHaveBeenCalledTimes(1)
    expect(service.getEncryptedFieldNames).toHaveBeenCalledTimes(1)
  })

  it('warns separately for a different tenant', async () => {
    const service = createService(['email'])
    await warnOnCiphertextLikeFallback({
      entity: 'auth:user', fields: ['email'], tenantId: 'tenant-1', reason: 'no-search-tokens', service,
    })
    await warnOnCiphertextLikeFallback({
      entity: 'auth:user', fields: ['email'], tenantId: 'tenant-2', reason: 'no-search-tokens', service,
    })
    expect(loggerModule.__warn).toHaveBeenCalledTimes(2)
  })

  it('does nothing without a service or with tenant encryption disabled', async () => {
    await warnOnCiphertextLikeFallback({
      entity: 'auth:user', fields: ['email'], tenantId: null, reason: 'no-search-tokens', service: null,
    })
    const previous = process.env.TENANT_DATA_ENCRYPTION
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    try {
      await warnOnCiphertextLikeFallback({
        entity: 'auth:user', fields: ['email'], tenantId: null, reason: 'no-search-tokens', service: createService(['email']),
      })
    } finally {
      if (previous === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = previous
    }
    expect(loggerModule.__warn).not.toHaveBeenCalled()
  })

  it('still warns while the KMS is unhealthy, because the column holds ciphertext on disk', async () => {
    const service = createService(['email'], { isEnabled: () => false })
    await warnOnCiphertextLikeFallback({
      entity: 'auth:user', fields: ['email'], tenantId: 'tenant-unhealthy', reason: 'no-search-tokens', service,
    })
    expect(loggerModule.__warn).toHaveBeenCalledTimes(1)
    expect(service.getEncryptedFieldNames).toHaveBeenCalledWith('auth:user', 'tenant-unhealthy', null, { ignoreRuntimeHealth: true })
  })

  it('ignores custom-field filters', async () => {
    const service = createService(['cf:secret_note'])
    await warnOnCiphertextLikeFallback({
      entity: 'example:todo', fields: ['cf:secret_note'], tenantId: null, reason: 'no-search-tokens', service,
    })
    expect(service.getEncryptedFieldNames).not.toHaveBeenCalled()
    expect(loggerModule.__warn).not.toHaveBeenCalled()
  })

  it('reports the disabled-search reason with its own hint', async () => {
    await warnOnCiphertextLikeFallback({
      entity: 'auth:user', fields: ['email'], tenantId: null, reason: 'search-disabled', service: createService(['email']),
    })
    expect(loggerModule.__warn.mock.calls[0][1]).toMatchObject({ reason: 'search-disabled' })
    expect(loggerModule.__warn.mock.calls[0][1].hint).toContain('OM_SEARCH_ENABLED')
  })

  it('reports values that are too short to tokenize', async () => {
    await warnOnCiphertextLikeFallback({
      entity: 'auth:user', fields: ['email'], tenantId: null, reason: 'no-indexable-tokens', service: createService(['email']),
    })
    expect(loggerModule.__warn.mock.calls[0][1]).toMatchObject({ reason: 'no-indexable-tokens' })
    expect(loggerModule.__warn.mock.calls[0][1].hint).toContain('OM_SEARCH_MIN_LEN')
  })

  it('reports development diagnostics on every request while logging only once', async () => {
    const onDiagnostic = jest.fn()
    const service = createService(['email'])
    const params = {
      entity: 'auth:user', fields: ['email'], tenantId: 'tenant-1',
      reason: 'no-search-tokens' as const, service, onDiagnostic,
    }
    await warnOnCiphertextLikeFallback(params)
    await warnOnCiphertextLikeFallback(params)
    expect(onDiagnostic).toHaveBeenCalledTimes(2)
    expect(loggerModule.__warn).toHaveBeenCalledTimes(1)
    expect(onDiagnostic.mock.calls[0][0]).toEqual({
      entity: 'auth:user', field: 'email', reason: 'no-search-tokens',
      hint: expect.stringContaining('query_index'),
    })
    expect(JSON.stringify(onDiagnostic.mock.calls)).not.toContain('tenant-1')
  })

  it('does not collect response diagnostics in production', async () => {
    const originalEnvironment = process.env.NODE_ENV
    process.env.NODE_ENV = 'production'
    try {
      const onDiagnostic = jest.fn()
      await warnOnCiphertextLikeFallback({
        entity: 'auth:user', fields: ['email'], tenantId: 'tenant-1',
        reason: 'no-search-tokens', service: createService(['email']), onDiagnostic,
      })
      expect(onDiagnostic).not.toHaveBeenCalled()
      expect(loggerModule.__warn).toHaveBeenCalledTimes(1)
    } finally {
      process.env.NODE_ENV = originalEnvironment
    }
  })

  it('never rethrows when the encryption lookup fails', async () => {
    const service = {
      isEnabled: () => true,
      getEncryptedFieldNames: jest.fn(async () => { throw new Error('kms down') }),
    }
    await expect(warnOnCiphertextLikeFallback({
      entity: 'auth:user', fields: ['email'], tenantId: null, reason: 'no-search-tokens', service,
    })).resolves.toBeUndefined()
    expect(loggerModule.__warn).not.toHaveBeenCalled()
    expect(loggerModule.__debug).toHaveBeenCalled()
  })
})

describe('normalizeColumnName', () => {
  it('converts camelCase to snake_case and lowercases', () => {
    expect(normalizeColumnName('firstName')).toBe('first_name')
    expect(normalizeColumnName('primaryEmail')).toBe('primary_email')
    expect(normalizeColumnName('display_name')).toBe('display_name')
    expect(normalizeColumnName('Email')).toBe('email')
  })
})

describe('encrypted equality diagnostics', () => {
  beforeEach(() => {
    resetCiphertextLikeWarnCache()
    loggerModule.__warn.mockClear()
    loggerModule.__debug.mockClear()
  })

  it('warns once per tenant and field independently of the text warning', async () => {
    const service = createService(['email'])
    const target = { entity: 'auth:user', fields: ['email'], tenantId: 'synthetic-scope', service }
    await warnOnCiphertextLikeFallback({ ...target, reason: 'no-search-tokens' })
    await warnOnCiphertextEqualityFilter(target)
    await warnOnCiphertextEqualityFilter(target)
    await warnOnCiphertextEqualityFilter({ ...target, tenantId: 'synthetic-other-scope' })

    expect(service.getEncryptedFieldNames).toHaveBeenCalledTimes(3)
    expect(loggerModule.__warn.mock.calls.map(([, details]) => details.reason)).toEqual([
      'no-search-tokens', 'equality-on-ciphertext', 'equality-on-ciphertext',
    ])
  })

  it('resolves grouped joined predicates against the joined entity encryption map', async () => {
    const joinMap = new Map(resolveJoins('roles', [{
      alias: 'member', entityId: 'auth:user', table: 'users',
      from: { field: 'id' }, to: { field: 'role_id' },
    }], () => null).map((join) => [join.alias, join]))
    const filters = normalizeFilters({ $or: [
      { 'member.email': { $eq: 'synthetic-match' } },
      { 'base.name': { $ne: null }, description: { $in: [] }, notes: { $nin: [null] } },
    ] })
    const service = createService(['email'])
    await warnOnQueryCiphertextEqualityFilters({
      ...partitionFilters('roles', filters, joinMap), joinMap,
      entity: 'auth:role', tenantId: 'synthetic-scope', getService: () => service,
    })

    expect(service.getEncryptedFieldNames.mock.calls).toEqual([['auth:user', 'synthetic-scope', null, { ignoreRuntimeHealth: true }]])
    expect(loggerModule.__warn).toHaveBeenCalledTimes(1)
    expect(loggerModule.__warn.mock.calls[0][1]).toMatchObject({ entity: 'auth:user', field: 'email' })
  })

  it('batches policy reads for plain equality and multiple joined entities without caching plaintext decisions', async () => {
    const tenantId = 'diagnostic-tenant'
    const execute = jest.fn(async (_sql: string, parameters: readonly unknown[]) => {
      const entityIds = parameters.slice(0, -1)
      return ['auth:role', 'auth:user', 'customers:customer_entity']
        .filter((entityId) => entityIds.includes(entityId))
        .map((entityId) => ({
          entity_id: entityId, tenant_id: tenantId, organization_id: null,
          fields_json: [{ field: 'secret' }],
        }))
    })
    const service = new TenantDataEncryptionService({ execute } as never, {
      kms: { isHealthy: () => true, getTenantDek: jest.fn(), createTenantDek: jest.fn() },
    })
    const joinMap = new Map(resolveJoins('roles', [
      { alias: 'member', entityId: 'auth:user', table: 'users', from: { field: 'id' }, to: { field: 'role_id' } },
      { alias: 'customer', entityId: 'customers:customer_entity', table: 'customers', from: { field: 'id' }, to: { field: 'role_id' } },
    ], () => null).map((join) => [join.alias, join]))
    const check = async (filter: Record<string, unknown>) => warnOnQueryCiphertextEqualityFilters({
      ...partitionFilters('roles', normalizeFilters(filter), joinMap), joinMap,
      entity: 'auth:role', tenantId, getService: () => service,
    })

    await check({ id: 'synthetic-id' })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(loggerModule.__warn).not.toHaveBeenCalled()
    await check({ id: 'synthetic-id' })
    expect(execute).toHaveBeenCalledTimes(2)

    execute.mockClear()
    await check({ secret: 'synthetic-value', 'member.secret': 'synthetic-value', 'customer.secret': 'synthetic-value' })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledWith(expect.stringContaining('entity_id in ('), [
      'auth:role', 'auth:user', 'customers:customer_entity', tenantId,
    ])
    expect(loggerModule.__warn).toHaveBeenCalledTimes(3)
    await check({ secret: 'synthetic-value', 'member.secret': 'synthetic-value', 'customer.secret': 'synthetic-value' })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(loggerModule.__warn.mock.calls)).not.toContain('synthetic-value')
  })

  it('warns during a KMS outage without reading keys and still respects the encryption switch', async () => {
    const previous = process.env.TENANT_DATA_ENCRYPTION
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const execute = jest.fn(async () => [{
      entity_id: 'auth:user', tenant_id: 'diagnostic-outage', organization_id: null,
      fields_json: [{ field: 'email' }],
    }])
    const kms = { isHealthy: () => false, getTenantDek: jest.fn(), createTenantDek: jest.fn() }
    const service = new TenantDataEncryptionService({ execute } as never, { kms })
    try {
      await warnOnCiphertextEqualityFilter({ entity: 'auth:user', fields: ['email'], tenantId: 'diagnostic-outage', service })
      expect(loggerModule.__warn).toHaveBeenCalledTimes(1)
      expect(execute).toHaveBeenCalledTimes(1)
      resetCiphertextLikeWarnCache()
      process.env.TENANT_DATA_ENCRYPTION = 'false'
      await warnOnCiphertextEqualityFilter({ entity: 'auth:user', fields: ['email'], tenantId: 'diagnostic-outage', service })
      expect(loggerModule.__warn).toHaveBeenCalledTimes(1)
      expect(execute).toHaveBeenCalledTimes(1)
      expect(kms.getTenantDek).not.toHaveBeenCalled()
      expect(kms.createTenantDek).not.toHaveBeenCalled()
    } finally {
      if (previous === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = previous
    }
  })

  it('omits multi-entity diagnostics for a legacy provider instead of adding serial policy reads', async () => {
    const service = createService([])
    const joinMap = new Map(resolveJoins('roles', [
      { alias: 'member', entityId: 'auth:user', table: 'users', from: { field: 'id' }, to: { field: 'role_id' } },
      { alias: 'customer', entityId: 'customers:customer_entity', table: 'customers', from: { field: 'id' }, to: { field: 'role_id' } },
    ], () => null).map((join) => [join.alias, join]))
    await warnOnQueryCiphertextEqualityFilters({
      ...partitionFilters('roles', normalizeFilters({ id: 'synthetic', 'member.id': 'synthetic', 'customer.id': 'synthetic' }), joinMap),
      joinMap, entity: 'auth:role', tenantId: 'legacy-tenant', getService: () => service,
    })
    expect(service.getEncryptedFieldNames).not.toHaveBeenCalled()
    expect(loggerModule.__warn).not.toHaveBeenCalled()
  })

  it('skips the production warning and encryption lookup', async () => {
    const environment = process.env.NODE_ENV
    process.env.NODE_ENV = 'production'
    try {
      const service = createService(['email'])
      await warnOnCiphertextEqualityFilter({
        entity: 'auth:user', fields: ['email'], tenantId: 'synthetic-scope', service,
      })
      const getService = jest.fn(() => service)
      const joinMap = new Map()
      await warnOnQueryCiphertextEqualityFilters({
        ...partitionFilters('users', normalizeFilters({ email: 'synthetic-match' }), joinMap),
        joinMap, entity: 'auth:user', tenantId: 'synthetic-scope', getService,
      })
      expect(getService).not.toHaveBeenCalled()
      expect(service.getEncryptedFieldNames).not.toHaveBeenCalled()
      expect(loggerModule.__warn).not.toHaveBeenCalled()
    } finally {
      process.env.NODE_ENV = environment
    }
  })

  it('shares a failed batch safely without exposing its error or changing the query', async () => {
    const getEncryptedFieldNamesBatch = jest.fn().mockRejectedValue(new Error('synthetic-private-policy-error'))
    const service = createService([], { getEncryptedFieldNamesBatch })
    const joinMap = new Map(resolveJoins('roles', [{
      alias: 'member', entityId: 'auth:user', table: 'users', from: { field: 'id' }, to: { field: 'role_id' },
    }], () => null).map((join) => [join.alias, join]))
    await expect(warnOnQueryCiphertextEqualityFilters({
      ...partitionFilters('roles', normalizeFilters({ name: 'synthetic', 'member.email': 'synthetic' }), joinMap),
      joinMap, entity: 'auth:role', tenantId: 'diagnostic-failure', getService: () => service,
    })).resolves.toBeUndefined()
    expect(getEncryptedFieldNamesBatch).toHaveBeenCalledTimes(1)
    expect(service.getEncryptedFieldNames).not.toHaveBeenCalled()
    expect(loggerModule.__warn).not.toHaveBeenCalled()
    expect(JSON.stringify(loggerModule.__debug.mock.calls)).not.toContain('synthetic-private-policy-error')
  })

  it('continues when the encryption lookup fails and leaves the error detail out of logs', async () => {
    const service = createService([], {
      getEncryptedFieldNames: jest.fn().mockRejectedValue(new Error('synthetic-error-detail')),
    })
    await expect(warnOnCiphertextEqualityFilter({
      entity: 'auth:user', fields: ['email'], tenantId: null, service,
    })).resolves.toBeUndefined()
    expect(loggerModule.__warn).not.toHaveBeenCalled()
    expect(loggerModule.__debug).toHaveBeenCalledWith('Ciphertext search warning check failed', { entity: 'auth:user' })
  })
})

describe('logger wiring', () => {
  it('uses the shared query logger namespace', () => {
    expect(createLogger).toHaveBeenCalledWith('shared')
  })
})
