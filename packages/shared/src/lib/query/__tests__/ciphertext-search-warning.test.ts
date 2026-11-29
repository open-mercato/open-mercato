import {
  normalizeColumnName,
  resetCiphertextLikeWarnCache,
  warnOnCiphertextEqualityFilter,
  warnOnCiphertextLikeFallback,
  warnOnQueryCiphertextEqualityFilters,
} from '../ciphertext-search-warning'
import { normalizeFilters, partitionFilters, resolveJoins } from '../join-utils'
import { createLogger } from '../../logger'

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

  it('does nothing when encryption is unavailable or disabled', async () => {
    await warnOnCiphertextLikeFallback({
      entity: 'auth:user', fields: ['email'], tenantId: null, reason: 'no-search-tokens', service: null,
    })
    await warnOnCiphertextLikeFallback({
      entity: 'auth:user',
      fields: ['email'],
      tenantId: null,
      reason: 'no-search-tokens',
      service: createService(['email'], { isEnabled: () => false }),
    })
    expect(loggerModule.__warn).not.toHaveBeenCalled()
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

    expect(service.getEncryptedFieldNames.mock.calls).toEqual([['auth:user', 'synthetic-scope', null]])
    expect(loggerModule.__warn).toHaveBeenCalledTimes(1)
    expect(loggerModule.__warn.mock.calls[0][1]).toMatchObject({ entity: 'auth:user', field: 'email' })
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
