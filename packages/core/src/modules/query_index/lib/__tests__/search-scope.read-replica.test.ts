import type { Kysely } from 'kysely'
import * as mikroModule from '@open-mercato/shared/lib/db/mikro'
import {
  isReadReplicaEligible,
  markPrimarySticky,
  registerReadReplicaRouter,
  runReadWithFallback,
  tagReplicaFailure,
  withReadReplica,
} from '@open-mercato/shared/lib/db/read-routing'
import {
  filterQueryIndexSearchRecords,
  type CustomStorageDatabase,
  type QueryIndexSearchScope,
} from '../search-scope'

function createStorageDbMock(
  executeImpl: () => Promise<Array<{ entity_type: string; entity_id: string; tenant_id: string | null; organization_id: string | null }>>,
): { db: Kysely<CustomStorageDatabase>; execute: jest.Mock } {
  const execute = jest.fn(executeImpl)
  const chain = {
    select: jest.fn(() => chain),
    where: jest.fn(() => chain),
    execute,
  }
  const db = {
    selectFrom: jest.fn(() => chain),
    withSchema: jest.fn(() => db),
  } as unknown as Kysely<CustomStorageDatabase>
  return { db, execute }
}

const CUSTOM_SCOPE: QueryIndexSearchScope = {
  searchableEntityTypes: ['customers:person'],
  blockedEntityTypes: [],
  tenantGlobalEntityTypes: [],
  registeredSourceTypes: ['customers:person'],
  customEntityStorage: true,
  customEntityStorageSchema: null,
}

const CANDIDATES = [
  { entityId: 'custom:widget', recordId: 'rec-1', tenantId: 'tenant-1', organizationId: 'org-1' },
]

describe('filterQueryIndexSearchRecords read-replica fallback', () => {
  afterEach(() => {
    registerReadReplicaRouter(undefined)
    jest.restoreAllMocks()
  })

  test('does not retry a caller-supplied replica handle before outer fallback switches to primary', async () => {
    registerReadReplicaRouter({ allowsSource: () => true, replicaAvailability: () => 'available' })
    const replicaError = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
    tagReplicaFailure(replicaError, 'replica:0')

    const replica = createStorageDbMock(async () => {
      throw replicaError
    })
    const primary = createStorageDbMock(async () => [
      { entity_type: 'custom:widget', entity_id: 'rec-1', tenant_id: 'tenant-1', organization_id: 'org-1' },
    ])
    const resolveDb = jest.fn(() => (isReadReplicaEligible() ? replica.db : primary.db))

    const allowed = await withReadReplica(
      () => runReadWithFallback(() => filterQueryIndexSearchRecords(resolveDb(), CUSTOM_SCOPE, CANDIDATES)),
      { source: 'api' },
    )

    expect(allowed).toEqual(CANDIDATES)
    expect(replica.execute).toHaveBeenCalledTimes(1)
    expect(primary.execute).toHaveBeenCalledTimes(1)
    expect(resolveDb).toHaveBeenCalledTimes(2)
  })

  test('acquires a fresh primary handle on retry when given a lazy database resolver', async () => {
    registerReadReplicaRouter({ allowsSource: () => true, replicaAvailability: () => 'available' })
    const replicaError = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
    tagReplicaFailure(replicaError, 'replica:0')

    const replica = createStorageDbMock(async () => {
      throw replicaError
    })
    const primary = createStorageDbMock(async () => [
      { entity_type: 'custom:widget', entity_id: 'rec-1', tenant_id: 'tenant-1', organization_id: 'org-1' },
    ])
    const resolveDb = jest.fn(() => (isReadReplicaEligible() ? replica.db : primary.db))

    const allowed = await withReadReplica(
      () => filterQueryIndexSearchRecords(resolveDb, CUSTOM_SCOPE, CANDIDATES),
      { source: 'api' },
    )

    expect(allowed).toEqual(CANDIDATES)
    expect(replica.execute).toHaveBeenCalledTimes(1)
    expect(primary.execute).toHaveBeenCalledTimes(1)
    expect(resolveDb).toHaveBeenCalledTimes(2)
  })

  test('uses type:read on fallback retry when db is omitted so the scope is not pinned sticky', async () => {
    registerReadReplicaRouter({ allowsSource: () => true, replicaAvailability: () => 'available' })
    const replicaError = Object.assign(new Error('canceling statement due to conflict with recovery'), { code: '40001' })
    tagReplicaFailure(replicaError, 'replica:0')

    const replica = createStorageDbMock(async () => {
      throw replicaError
    })
    const primary = createStorageDbMock(async () => [
      { entity_type: 'custom:widget', entity_id: 'rec-1', tenant_id: 'tenant-1', organization_id: 'org-1' },
    ])
    const getKysely = jest.fn((opts?: { type?: 'read' | 'write' }) => {
      if (opts?.type === 'read') {
        return isReadReplicaEligible() ? replica.db : primary.db
      }
      markPrimarySticky()
      return primary.db
    })
    jest.spyOn(mikroModule, 'getOrm').mockResolvedValue({ em: { getKysely } } as never)

    const allowed = await withReadReplica(async () => {
      const result = await filterQueryIndexSearchRecords(undefined, CUSTOM_SCOPE, CANDIDATES)
      expect(isReadReplicaEligible()).toBe(true)
      return result
    }, { source: 'api' })

    expect(allowed).toEqual(CANDIDATES)
    expect(replica.execute).toHaveBeenCalledTimes(1)
    expect(primary.execute).toHaveBeenCalledTimes(1)
    expect(getKysely).toHaveBeenNthCalledWith(1, { type: 'read' })
    expect(getKysely).toHaveBeenNthCalledWith(2, { type: 'read' })
  })
})
