import { isQueryIndexExcludedEntityType, registerQueryIndexExcludedEntityTypes } from '../lib/excluded-entity-types'
import { isQueryIndexEntityExcluded } from '../lib/entity-exclusions'
import { reindexEntity } from '../lib/reindexer'
import { upsertIndexBatch } from '../lib/batch'
import handleUpsertOne from '../subscribers/upsert_one'

type ExcludedRegistry = typeof import('../lib/excluded-entity-types')

const EXCLUDED_TYPE = 'excluded_fixture:secret_row'

function untouchableDb() {
  const touched: string[] = []
  const record = (operation: string) => () => {
    touched.push(operation)
    throw new Error(`[internal] ${operation} must not run for an excluded entity type`)
  }
  return {
    touched,
    db: {
      selectFrom: record('selectFrom'),
      insertInto: record('insertInto'),
      updateTable: record('updateTable'),
      deleteFrom: record('deleteFrom'),
      transaction: record('transaction'),
    },
  }
}

describe('query-index excluded entity types', () => {
  beforeAll(() => registerQueryIndexExcludedEntityTypes(` ${EXCLUDED_TYPE} `, ''))

  it('normalizes registrations and shares them across module instances', () => {
    let isolated: ExcludedRegistry | undefined
    jest.isolateModules(() => {
      isolated = jest.requireActual<ExcludedRegistry>('../lib/excluded-entity-types')
    })
    expect(isolated?.isQueryIndexExcludedEntityType(EXCLUDED_TYPE)).toBe(true)
    expect(isQueryIndexExcludedEntityType(` ${EXCLUDED_TYPE}`)).toBe(true)
    expect(isQueryIndexExcludedEntityType('')).toBe(false)
    expect(isQueryIndexExcludedEntityType('example:todo')).toBe(false)
  })

  it('refuses a reindex with a stated reason before resolving the source table', async () => {
    const { db, touched } = untouchableDb()
    const em = {
      getKysely: () => db,
      getMetadata: () => { throw new Error('[internal] metadata must not be read for an excluded entity type') },
    }
    const result = await reindexEntity(em as never, { entityType: EXCLUDED_TYPE, tenantId: 't1', organizationId: 'o1', force: true })
    expect(result).toEqual({ processed: 0, total: 0, tenantScopes: [], scopes: [], refused: 'excluded-entity-type' })
    expect(touched).toEqual([])
  })

  it('keeps registered exclusions when the operator changes the blocklist', async () => {
    const environment = jest.replaceProperty(process, 'env', {
      ...process.env,
      OM_QUERY_INDEX_ENTITY_BLOCKLIST: `${EXCLUDED_TYPE},example:configured`,
    })
    try {
      const { db, touched } = untouchableDb()
      const em = { getKysely: () => db }
      await expect(reindexEntity(em as never, { entityType: EXCLUDED_TYPE, force: true }))
        .resolves.toMatchObject({ refused: 'excluded-entity-type' })
      await expect(reindexEntity(em as never, { entityType: 'example:configured', force: true }))
        .resolves.toMatchObject({ refused: 'configured-entity-exclusion' })
      expect(touched).toEqual([])

      process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST = `-${EXCLUDED_TYPE},-customers:customer_interaction`
      expect(isQueryIndexEntityExcluded(EXCLUDED_TYPE)).toBe(true)
      expect(isQueryIndexEntityExcluded('customers:customer_interaction')).toBe(false)

      delete process.env.OM_QUERY_INDEX_ENTITY_BLOCKLIST
      expect(isQueryIndexEntityExcluded(EXCLUDED_TYPE)).toBe(true)
      expect(isQueryIndexEntityExcluded('customers:customer_interaction')).toBe(true)
      expect(isQueryIndexEntityExcluded('example:configured')).toBe(false)
    } finally {
      environment.restore()
    }
  })

  it('writes no batch rows or tokens for an excluded entity type', async () => {
    const { db, touched } = untouchableDb()
    const rows = [{ id: 'row-1', organization_id: 'o1', tenant_id: 't1', value: 'secret@example.com' }]
    const result = await upsertIndexBatch(db as never, EXCLUDED_TYPE, rows, { orgId: 'o1', tenantId: 't1' })
    expect(result).toEqual({ attempted: 0, written: 0, failedRecordIds: [], searchTokenFailures: 0 })
    expect(touched).toEqual([])
  })

  it('ignores a single-record upsert event for an excluded entity type', async () => {
    const resolve = jest.fn(() => { throw new Error('[internal] nothing may be resolved for an excluded entity type') })
    await handleUpsertOne({ entityType: EXCLUDED_TYPE, recordId: 'row-1', tenantId: 't1', organizationId: 'o1' }, { resolve })
    expect(resolve).not.toHaveBeenCalled()
  })
})
