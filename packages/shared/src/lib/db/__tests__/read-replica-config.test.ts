import { ReadReplicaConfigError, redactDatabaseUrl, resolveReadReplicaConfig } from '../read-replica-config'

const PRIMARY = 'postgresql://app:secret@primary.internal:5432/mercato'

function resolve(env: Record<string, string | undefined>, primaryPoolMax = 20) {
  return resolveReadReplicaConfig({ DATABASE_URL: PRIMARY, ...env } as NodeJS.ProcessEnv, primaryPoolMax)
}

describe('resolveReadReplicaConfig', () => {
  test('returns null when DATABASE_READ_URL is unset or blank', () => {
    expect(resolve({})).toBeNull()
    expect(resolve({ DATABASE_READ_URL: '' })).toBeNull()
    expect(resolve({ DATABASE_READ_URL: ' , ,' })).toBeNull()
  })

  test('accepts a single entry with defaults', () => {
    const config = resolve({ DATABASE_READ_URL: 'postgres://app:secret@replica-1.internal:5432/mercato' })
    expect(config).not.toBeNull()
    expect(config?.urls).toEqual(['postgres://app:secret@replica-1.internal:5432/mercato'])
    expect([...(config?.sources ?? [])].sort()).toEqual(['api', 'page', 'portal', 'public-token'])
    expect(config?.poolMin).toBe(0)
    expect(config?.poolMax).toBe(20)
    expect(config?.failureCooldownMs).toBe(30_000)
    expect(config?.maxLagMs).toBeUndefined()
    expect(config?.droppedPrimaryDuplicate).toBe(false)
  })

  test('trims a list, drops empty entries and duplicates', () => {
    const config = resolve({
      DATABASE_READ_URL: ' postgresql://app@replica-1/mercato , ,postgresql://app@replica-2:5432/mercato,postgres://app@replica-1:5432/mercato ',
    })
    expect(config?.urls).toEqual(['postgresql://app@replica-1/mercato', 'postgresql://app@replica-2:5432/mercato'])
  })

  test('drops an entry equal to DATABASE_URL and reports it', () => {
    const config = resolve({ DATABASE_READ_URL: `${PRIMARY.replace('postgresql:', 'postgres:')},postgresql://app@replica-1/mercato` })
    expect(config?.urls).toEqual(['postgresql://app@replica-1/mercato'])
    expect(config?.droppedPrimaryDuplicate).toBe(true)
  })

  test('a list holding only the primary leaves no replicas', () => {
    const config = resolve({ DATABASE_READ_URL: PRIMARY })
    expect(config?.urls).toEqual([])
    expect(config?.droppedPrimaryDuplicate).toBe(true)
  })

  test('rejects an invalid URL without echoing credentials', () => {
    expect(() => resolve({ DATABASE_READ_URL: 'not a url' })).toThrow(ReadReplicaConfigError)
    try {
      resolve({ DATABASE_READ_URL: 'mysql://root:hunter2@replica-1/mercato' })
      throw new Error('expected failure')
    } catch (error) {
      expect(error).toBeInstanceOf(ReadReplicaConfigError)
      expect((error as Error).message).toContain('[internal]')
      expect((error as Error).message).not.toContain('hunter2')
      expect((error as Error).message).toContain('mysql://replica-1')
    }
  })

  test('parses sources, the "none" token and rejects forbidden or unknown sources', () => {
    const replica = 'postgresql://app@replica-1/mercato'
    expect([...(resolve({ DATABASE_READ_URL: replica, DATABASE_READ_SOURCES: 'api, Worker ,scheduler' })?.sources ?? [])])
      .toEqual(['api', 'worker', 'scheduler'])
    expect(resolve({ DATABASE_READ_URL: replica, DATABASE_READ_SOURCES: 'none' })?.sources.size).toBe(0)
    expect(() => resolve({ DATABASE_READ_URL: replica, DATABASE_READ_SOURCES: 'none,api' })).toThrow(ReadReplicaConfigError)
    expect(() => resolve({ DATABASE_READ_URL: replica, DATABASE_READ_SOURCES: 'api,maintenance' })).toThrow(/maintenance/)
    expect(() => resolve({ DATABASE_READ_URL: replica, DATABASE_READ_SOURCES: 'identity' })).toThrow(/identity/)
    expect(() => resolve({ DATABASE_READ_URL: replica, DATABASE_READ_SOURCES: 'api,cron' })).toThrow(/unknown source "cron"/)
  })

  test('reads pool sizes, cooldown and the lag gate', () => {
    const config = resolve({
      DATABASE_READ_URL: 'postgresql://app@replica-1/mercato',
      DB_READ_POOL_MIN: '2',
      DB_READ_POOL_MAX: '8',
      DATABASE_READ_FAILURE_COOLDOWN_MS: '5000',
      DATABASE_READ_MAX_LAG_MS: '250',
    })
    expect(config?.poolMin).toBe(2)
    expect(config?.poolMax).toBe(8)
    expect(config?.failureCooldownMs).toBe(5000)
    expect(config?.maxLagMs).toBe(250)
  })

  test('rejects invalid numeric settings', () => {
    const replica = 'postgresql://app@replica-1/mercato'
    expect(() => resolve({ DATABASE_READ_URL: replica, DB_READ_POOL_MAX: '0' })).toThrow(ReadReplicaConfigError)
    expect(() => resolve({ DATABASE_READ_URL: replica, DB_READ_POOL_MIN: '9', DB_READ_POOL_MAX: '4' })).toThrow(ReadReplicaConfigError)
    expect(() => resolve({ DATABASE_READ_URL: replica, DATABASE_READ_FAILURE_COOLDOWN_MS: 'soon' })).toThrow(ReadReplicaConfigError)
    expect(() => resolve({ DATABASE_READ_URL: replica, DATABASE_READ_MAX_LAG_MS: '-1' })).toThrow(ReadReplicaConfigError)
  })
})

describe('redactDatabaseUrl', () => {
  test('keeps only protocol, host and port', () => {
    expect(redactDatabaseUrl('postgresql://user:pass@db.example:6543/app?sslmode=require')).toBe('postgresql://db.example:6543')
    expect(redactDatabaseUrl('::')).toBe('<unparseable url>')
  })
})

describe('per-module read replicas', () => {
  test('parses DATABASE_READ_URL__<MODULE_ID> lists next to the shared list', () => {
    const config = resolve({
      DATABASE_READ_URL: 'postgresql://app@shared-1/mercato',
      DATABASE_READ_URL__CATALOG: ' postgresql://app@catalog-1/mercato, postgresql://app@catalog-2/mercato ',
      DATABASE_READ_URL__CUSTOMER_ACCOUNTS: 'postgresql://app@portal-1/mercato',
    })
    expect(config?.urls).toEqual(['postgresql://app@shared-1/mercato'])
    expect(Object.fromEntries(config?.moduleUrls ?? [])).toEqual({
      catalog: ['postgresql://app@catalog-1/mercato', 'postgresql://app@catalog-2/mercato'],
      customer_accounts: ['postgresql://app@portal-1/mercato'],
    })
  })

  test('module replicas alone enable the feature', () => {
    const config = resolve({ DATABASE_READ_URL__SEARCH: 'postgresql://app@search-1/mercato' })
    expect(config?.urls).toEqual([])
    expect(config?.moduleUrls.get('search')).toEqual(['postgresql://app@search-1/mercato'])
  })

  test('blank module lists are ignored and the primary is dropped from module lists', () => {
    const config = resolve({
      DATABASE_READ_URL__CATALOG: ' , ',
      DATABASE_READ_URL__SALES: `${PRIMARY},postgresql://app@sales-1/mercato,postgresql://app@sales-1:5432/mercato`,
    })
    expect(config?.moduleUrls.has('catalog')).toBe(false)
    expect(config?.moduleUrls.get('sales')).toEqual(['postgresql://app@sales-1/mercato'])
    expect(config?.droppedPrimaryDuplicate).toBe(true)
  })

  test('only blank module lists means off', () => {
    expect(resolve({ DATABASE_READ_URL__CATALOG: '' })).toBeNull()
  })

  test('a module list holding only the primary stays declared with no replicas', () => {
    const config = resolve({ DATABASE_READ_URL: 'postgresql://app@shared-1/mercato', DATABASE_READ_URL__CATALOG: PRIMARY })
    expect(config?.moduleUrls.get('catalog')).toEqual([])
    expect(config?.droppedPrimaryDuplicate).toBe(true)
  })

  test('rejects the same module configured twice', () => {
    expect(() => resolve({
      DATABASE_READ_URL__CATALOG: 'postgresql://app@catalog-1/mercato',
      DATABASE_READ_URL__catalog: 'postgresql://app@catalog-2/mercato',
    })).toThrow(/more than once/)
  })

  test('rejects a suffix that is not a module id and invalid module URLs', () => {
    expect(() => resolve({ 'DATABASE_READ_URL__1CATALOG': 'postgresql://app@r/mercato' })).toThrow(/module id/)
    expect(() => resolve({ 'DATABASE_READ_URL__CATALOG-X': 'postgresql://app@r/mercato' })).toThrow(/module id/)
    expect(() => resolve({ DATABASE_READ_URL__CATALOG: 'redis://cache/0' })).toThrow(ReadReplicaConfigError)
  })
})
