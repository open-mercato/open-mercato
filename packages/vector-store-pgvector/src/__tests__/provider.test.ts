import { linksSchema, presenterSchema } from '../presentation'
import {
  PGVECTOR_PROVIDER_ID,
  createPgVectorStoreAdapter,
  describePgVectorConfigFields,
  pgVectorProviderSettingsSchema,
  vectorStoreProvider,
  type PgVectorPoolLike,
} from '../index'

function makeMockPool() {
  const query = jest.fn(async (sql: string) => {
    if (sql.includes('pg_extension')) {
      return { rows: [{ installed: true, installable: true }], rowCount: 1 }
    }
    if (sql.includes('count(*)')) {
      return { rows: [{ total: '3' }], rowCount: 1 }
    }
    if (sql.includes('atttypmod')) {
      return { rows: [{ atttypmod: 1536 }], rowCount: 1 }
    }
    return { rows: [], rowCount: 0 }
  })
  const release = jest.fn()
  const connect = jest.fn(async () => ({ query, release }))
  const end = jest.fn(async () => undefined)
  const pool: PgVectorPoolLike = { query, connect, end }
  return { pool, query, connect, release, end }
}

describe('@open-mercato/vector-store-pgvector', () => {
  it('exports a qualified contract v1 provider definition', () => {
    expect(vectorStoreProvider.contractVersion).toBe(1)
    expect(vectorStoreProvider.id).toBe(PGVECTOR_PROVIDER_ID)
    expect(vectorStoreProvider.driverId).toBe('pgvector')
    expect(vectorStoreProvider.edition).toBe('oss')
    expect(vectorStoreProvider.qualified).toBe(true)
    expect(vectorStoreProvider.capabilities.list).toBe(true)
    expect(vectorStoreProvider.capabilities.purge).toBe(true)
  })

  it('rejects unknown settings keys without echoing values', () => {
    const parsed = pgVectorProviderSettingsSchema.safeParse({ unknownSecret: 'super-secret' })
    expect(parsed.success).toBe(false)
  })

  it('does not close a borrowed host pool when close() is called', async () => {
    const { pool, end } = makeMockPool()
    const instance = await vectorStoreProvider.create({ pool }, { env: {} })
    expect(await instance.driver.count?.({ tenantId: '00000000-0000-4000-8000-000000000001' })).toBe(3)
    expect(await instance.getHealth()).toEqual({ status: 'ready', reasonCode: null })
    await instance.close()
    expect(end).not.toHaveBeenCalled()
  })

  it('closes a self-owned pool when ownsPool is true', async () => {
    const { pool, end } = makeMockPool()
    const driver = createPgVectorStoreAdapter({
      pool,
      ownsPool: true,
      storage: {
        schema: 'public',
        tableName: 'vector_search',
        tableIdent: '"public"."vector_search"',
        migrationsIdent: '"public"."vector_search_migrations"',
        dimension: 1536,
        distanceMetric: 'cosine',
      },
    })
    await driver.close()
    expect(end).toHaveBeenCalledTimes(1)
  })

  it('reports safe config field presence without leaking values', () => {
    const fields = describePgVectorConfigFields({ DATABASE_URL: 'postgres://secret:pass@host/db' })
    expect(fields.find((field) => field.name === 'DATABASE_URL')?.set).toBe(true)
    expect(JSON.stringify(fields)).not.toContain('secret')
    expect(JSON.stringify(fields)).not.toContain('pass')
  })

  it('delegates to host.createPgVectorHostDriver when supplied', async () => {
    const { pool } = makeMockPool()
    const hostDriver = createPgVectorStoreAdapter({
      pool,
      ownsPool: false,
      supportsIndexDocFilter: true,
      supportsAccessTerms: true,
      storage: {
        schema: 'public',
        tableName: 'vector_search',
        tableIdent: '"public"."vector_search"',
        migrationsIdent: '"public"."vector_search_migrations"',
        dimension: 1536,
        distanceMetric: 'cosine',
      },
    })
    const createPgVectorHostDriver = jest.fn(() => hostDriver)
    const instance = await vectorStoreProvider.create({}, { createPgVectorHostDriver })
    expect(createPgVectorHostDriver).toHaveBeenCalledTimes(1)
    expect(instance.capabilities.indexDocFilter).toBe(true)
    expect(instance.capabilities.accessTerms).toBe(true)
  })

  it('forwards OM_DB_DEFAULT_TIMEZONE to standalone pg pools via getPgSessionConfig()', async () => {
    const { pool, end } = makeMockPool()
    const poolConfigs: Array<Record<string, unknown>> = []
    const PoolMock = jest.fn((config: Record<string, unknown>) => {
      poolConfigs.push(config)
      return pool
    })

    await jest.isolateModulesAsync(async () => {
      jest.doMock('pg', () => ({ Pool: PoolMock }))
      const { vectorStoreProvider: isolatedProvider } = await import('../index')

      const scoped = await isolatedProvider.create(
        {},
        {
          env: {
            DATABASE_URL: 'postgres://localhost:5432/mercato',
            OM_DB_DEFAULT_TIMEZONE: 'Europe/Warsaw',
          },
        },
      )
      await scoped.close()

      const unscoped = await isolatedProvider.create(
        {},
        {
          env: {
            DATABASE_URL: 'postgres://localhost:5432/mercato',
          },
        },
      )
      await unscoped.close()

      await expect(
        isolatedProvider.create(
          {},
          {
            env: {
              DATABASE_URL: 'postgres://localhost:5432/mercato',
              OM_DB_DEFAULT_TIMEZONE: 'Not/A_Zone',
            },
          },
        ),
      ).rejects.toThrow(/OM_DB_DEFAULT_TIMEZONE/)
    })

    expect(poolConfigs).toEqual([
      {
        connectionString: 'postgres://localhost:5432/mercato',
        options: '-c TimeZone=Europe/Warsaw',
      },
      {
        connectionString: 'postgres://localhost:5432/mercato',
      },
    ])
    expect(end).toHaveBeenCalledTimes(2)
  })
})

describe('stored presentation metadata', () => {
  it('accepts display values and rejects malformed persisted data', () => {
    const presenter = { title: 'Customer', subtitle: 'Contact' }
    const links = [{ href: '/customers', kind: 'primary' }]
    expect(presenterSchema.parse(presenter)).toEqual(presenter)
    expect(linksSchema.parse(links)).toEqual(links)
    expect(presenterSchema.safeParse({ title: 42 }).success).toBe(false)
    expect(linksSchema.safeParse([{ href: null }]).success).toBe(false)
  })
})
