/** @jest-environment node */
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import * as searchScopeModule from '@open-mercato/core/modules/query_index/lib/search-scope'
import * as searchTokensModule from '@open-mercato/core/modules/query_index/lib/search-tokens'
import { TokenSearchStrategy } from '../strategies/token.strategy'

function createTrackingDb() {
  const executed: Array<{ sql: string; parameters: readonly unknown[] }> = []
  const db = new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => ({
        init: async () => undefined,
        acquireConnection: async () => ({
          executeQuery: async <R>(compiled: CompiledQuery) => {
            executed.push({ sql: compiled.sql, parameters: compiled.parameters })
            return { rows: [] as R[] }
          },
          streamQuery: async function* () { /* unused */ },
        }),
        beginTransaction: async () => undefined,
        commitTransaction: async () => undefined,
        rollbackTransaction: async () => undefined,
        releaseConnection: async () => undefined,
        destroy: async () => undefined,
      }),
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, executed }
}

describe('TokenSearchStrategy when OM_SEARCH_ENABLED is disabled', () => {
  const originalEnv = { ...process.env }

  afterEach(() => {
    process.env = { ...originalEnv }
    jest.restoreAllMocks()
  })

  it('reports isAvailable()=true by default and when OM_SEARCH_ENABLED=true', async () => {
    delete process.env.OM_SEARCH_ENABLED
    const { db } = createTrackingDb()
    const strategy = new TokenSearchStrategy(db)
    expect(await strategy.isAvailable()).toBe(true)

    process.env.OM_SEARCH_ENABLED = 'true'
    expect(await strategy.isAvailable()).toBe(true)
  })

  it.each(['false', '0', 'no', 'off', 'FALSE'])(
    'reports isAvailable()=false and short-circuits search/index/bulkIndex with zero DB queries for OM_SEARCH_ENABLED=%s',
    async (rawValue) => {
      process.env.OM_SEARCH_ENABLED = rawValue
      const { db, executed } = createTrackingDb()
      const scopeSpy = jest.spyOn(searchScopeModule, 'resolveQueryIndexSearchScope')
      const replaceOneSpy = jest.spyOn(searchTokensModule, 'replaceSearchTokensForRecord')
      const replaceBatchSpy = jest.spyOn(searchTokensModule, 'replaceSearchTokensForBatch')
      const getEncryptedFieldNames = jest.fn(async () => ['email'])

      const strategy = new TokenSearchStrategy(db, {
        encryptionService: {
          isEnabled: () => true,
          getEncryptedFieldNames,
        } as any,
      })

      expect(await strategy.isAvailable()).toBe(false)

      const results = await strategy.search('alice', {
        tenantId: '11111111-1111-4111-8111-111111111111',
      })
      expect(results).toEqual([])

      await strategy.index({
        entityId: 'customers:customer_entity',
        recordId: '22222222-2222-4222-8222-222222222222',
        tenantId: '11111111-1111-4111-8111-111111111111',
        organizationId: '33333333-3333-4333-8333-333333333333',
        fields: { display_name: 'Alice', 'cf:notes': 'secret' },
      })

      await strategy.bulkIndex([
        {
          entityId: 'customers:customer_entity',
          recordId: '22222222-2222-4222-8222-222222222222',
          tenantId: '11111111-1111-4111-8111-111111111111',
          organizationId: '33333333-3333-4333-8333-333333333333',
          fields: { display_name: 'Alice', 'cf:notes': 'secret' },
        },
      ])

      expect(executed).toEqual([])
      expect(scopeSpy).not.toHaveBeenCalled()
      expect(replaceOneSpy).not.toHaveBeenCalled()
      expect(replaceBatchSpy).not.toHaveBeenCalled()
      expect(getEncryptedFieldNames).not.toHaveBeenCalled()
    },
  )
})
