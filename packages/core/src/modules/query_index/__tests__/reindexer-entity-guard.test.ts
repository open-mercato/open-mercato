import { reindexEntity } from '../lib/reindexer'
import { isQueryIndexEntityExcluded } from '../lib/entity-exclusions'
import { collectNormalizedSearchTokens } from '../lib/search-tokens'

function createTrackingKysely() {
  const selectedTables: string[] = []
  const chain: any = {
    select: () => chain,
    selectAll: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: () => chain,
    groupBy: () => chain,
    execute: async () => [],
    executeTakeFirst: async () => undefined,
  }
  const db: any = {
    selectFrom: (table: any) => {
      selectedTables.push(String(table))
      return chain
    },
    deleteFrom: () => chain,
    insertInto: () => chain,
    updateTable: () => chain,
  }
  return { db, selectedTables }
}

function makeEm(metaByClass: Record<string, string>) {
  const { db, selectedTables } = createTrackingKysely()
  const all = Object.entries(metaByClass).map(([className, tableName]) => ({ className, tableName }))
  const em: any = {
    getKysely: () => db,
    getMetadata: () => ({
      find: (className: string) => {
        const tableName = metaByClass[className]
        return tableName ? { tableName } : undefined
      },
      getAll: () => all,
    }),
  }
  return { em, selectedTables }
}

describe('reindexEntity entity-type guard (issue #2705)', () => {
  let warnSpy: jest.SpyInstance

  beforeEach(() => {
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    warnSpy.mockRestore()
  })

  it('matches exact configured IDs and skips bulk reindex before reading the source', async () => {
    const environment = jest.replaceProperty(process, 'env', {
      ...process.env,
      OM_QUERY_INDEX_ENTITY_BLOCKLIST: ' example:todo, example:private_entry ',
    })
    try {
      const { em, selectedTables } = makeEm({ Todo: 'todos' })
      expect(isQueryIndexEntityExcluded('example:private_entry')).toBe(true)
      expect(isQueryIndexEntityExcluded('example:todo_item')).toBe(false)
      expect(isQueryIndexEntityExcluded('other:todo')).toBe(false)
      expect(collectNormalizedSearchTokens({
        entityType: 'example:todo',
        recordId: '00000000-0000-4000-8000-000000000001',
        doc: { title: 'Sample title' },
      })).toEqual([])

      await expect(reindexEntity(em, { entityType: 'example:todo', force: true })).resolves.toEqual({
        processed: 0,
        total: 0,
        tenantScopes: [],
        scopes: [],
        refused: 'configured-entity-exclusion',
      })
      expect(selectedTables).toEqual([])

      environment.replaceValue({ ...process.env, OM_QUERY_INDEX_ENTITY_BLOCKLIST: '' })
      expect(isQueryIndexEntityExcluded('example:todo')).toBe(false)
      expect(isQueryIndexEntityExcluded('customers:customer_interaction')).toBe(true)

      await expect(reindexEntity(em, { entityType: 'customers:customer_interaction', force: true })).resolves.toEqual({
        processed: 0,
        total: 0,
        tenantScopes: [],
        scopes: [],
        refused: 'configured-entity-exclusion',
      })
      expect(selectedTables).toEqual([])
    } finally {
      environment.restore()
    }
  })

  it('refuses to reindex an entity type that does not resolve to registered metadata', async () => {
    const { em, selectedTables } = makeEm({ Todo: 'todos' })

    const result = await reindexEntity(em, { entityType: 'foo:auth_user', tenantId: 't1', organizationId: 'o1' })

    expect(result).toEqual({ processed: 0, total: 0, tenantScopes: [], scopes: [] })
    // The attacker-derived table (`auth_users`) must never be read from.
    expect(selectedTables).toEqual([])
  })

  it('does not pluralize an arbitrary id into an existing system table', async () => {
    const { em, selectedTables } = makeEm({ Todo: 'todos' })

    const result = await reindexEntity(em, { entityType: 'foo:user', tenantId: 't1', organizationId: 'o1' })

    expect(result.processed).toBe(0)
    expect(selectedTables).toEqual([])
  })

  it('still rejects the search_tokens table guard for registered tokens', async () => {
    const { em, selectedTables } = makeEm({ SearchToken: 'search_tokens' })

    const result = await reindexEntity(em, { entityType: 'query_index:search_token', tenantId: 't1', organizationId: 'o1' })

    expect(result).toEqual({ processed: 0, total: 0, tenantScopes: [], scopes: [] })
    expect(selectedTables).toEqual([])
  })
})
