import { buildDriverOptions, resolvePoolConfig } from '../mikro'

const originalEnv = { ...process.env }

afterEach(() => {
  process.env = { ...originalEnv }
})

describe('buildDriverOptions', () => {
  test('primary options keep the historic shape', () => {
    process.env.DATABASE_URL = 'postgresql://app@primary/mercato'
    delete process.env.DB_SSL
    const poolConfig = resolvePoolConfig({
      NODE_ENV: 'production',
      DB_POOL_ACQUIRE_TIMEOUT: '7000',
      DB_STATEMENT_TIMEOUT_MS: '15000',
      DB_LOCK_TIMEOUT_MS: '2000',
    } as NodeJS.ProcessEnv)
    expect(buildDriverOptions('primary', poolConfig)).toEqual({
      connectionTimeoutMillis: 7000,
      idle_in_transaction_session_timeout: 120_000,
      statement_timeout: 15000,
      lock_timeout: 2000,
      options: undefined,
      ssl: undefined,
    })
  })

  test('replica options match the primary except for the read-only session flag', () => {
    process.env.DATABASE_URL = 'postgresql://app@primary/mercato?sslmode=require'
    delete process.env.DB_SSL
    const poolConfig = resolvePoolConfig({
      NODE_ENV: 'development',
      DB_STATEMENT_TIMEOUT_MS: '15000',
    } as NodeJS.ProcessEnv)
    const primary = buildDriverOptions('primary', poolConfig)
    const replica = buildDriverOptions('replica', poolConfig, 'postgresql://app@replica/mercato?sslmode=require')
    const { options: primarySession, ...primaryRest } = primary
    const { options: replicaSession, ...replicaRest } = replica
    expect(replicaRest).toEqual(primaryRest)
    expect(primarySession).toBe('-c idle_session_timeout=600000')
    expect(replicaSession).toBe('-c idle_session_timeout=600000 -c default_transaction_read_only=on')
  })

  test('replica TLS follows the replica URL or DB_SSL', () => {
    process.env.DATABASE_URL = 'postgresql://app@primary/mercato'
    delete process.env.DB_SSL
    const poolConfig = resolvePoolConfig({ NODE_ENV: 'production' } as NodeJS.ProcessEnv)
    expect(buildDriverOptions('replica', poolConfig, 'postgresql://app@replica/mercato').ssl).toBeUndefined()
    expect(buildDriverOptions('replica', poolConfig, 'postgresql://app@replica/mercato?sslmode=require').ssl)
      .toEqual({ rejectUnauthorized: true })
    process.env.DB_SSL = 'true'
    expect(buildDriverOptions('replica', poolConfig, 'postgresql://app@replica/mercato').ssl).toEqual({ rejectUnauthorized: true })
    expect(buildDriverOptions('replica', poolConfig, 'postgresql://app@replica/mercato').options)
      .toBe('-c default_transaction_read_only=on')
  })
})
