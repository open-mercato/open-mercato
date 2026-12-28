import type { EntityManager } from '@mikro-orm/postgresql'
import { ActionLogService } from '../actionLogService'
import { createAuditLogsPrivacyHandler } from '../../lib/privacy'
import { buildActionLogQueryHarness } from './actionLogServiceQueryHarness'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG_ID = '33333333-3333-4333-8333-333333333333'
const PERSON_ID = '44444444-4444-4444-8444-444444444444'

function createMockEm(options: {
  selectPages?: Array<Array<Record<string, unknown>>>
  countValue?: number
  updatedIds?: string[][]
  deleteRows?: number
} = {}) {
  const selectPages = [...(options.selectPages ?? [[]])]
  const updatedIds = [...(options.updatedIds ?? [])]
  const updates: Array<{ set: Record<string, unknown>; wheres: Array<unknown[]> }> = []
  const deletes: Array<{ wheres: Array<unknown[]> }> = []
  const selectWheres: Array<unknown[]> = []

  const makeSelectChain = () => {
    const chain: Record<string, any> = {
      select: jest.fn(() => chain),
      where: jest.fn((...args: unknown[]) => {
        selectWheres.push(args)
        return chain
      }),
      orderBy: jest.fn(() => chain),
      limit: jest.fn(() => chain),
      execute: jest.fn(async () => selectPages.shift() ?? []),
      executeTakeFirst: jest.fn(async () => ({ count: options.countValue ?? 0 })),
    }
    return chain
  }

  const makeUpdateChain = () => {
    const record = { set: {} as Record<string, unknown>, wheres: [] as Array<unknown[]> }
    updates.push(record)
    const chain: Record<string, any> = {
      set: jest.fn((values: Record<string, unknown>) => {
        record.set = values
        return chain
      }),
      where: jest.fn((...args: unknown[]) => {
        record.wheres.push(args)
        return chain
      }),
      returning: jest.fn(() => chain),
      execute: jest.fn(async () => (updatedIds.shift() ?? []).map((id) => ({ id }))),
    }
    return chain
  }

  const makeDeleteChain = () => {
    const record = { wheres: [] as Array<unknown[]> }
    deletes.push(record)
    const chain: Record<string, any> = {
      where: jest.fn((...args: unknown[]) => {
        record.wheres.push(args)
        return chain
      }),
      executeTakeFirst: jest.fn(async () => ({ numDeletedRows: BigInt(options.deleteRows ?? 0) })),
    }
    return chain
  }

  const kysely = {
    selectFrom: jest.fn(() => makeSelectChain()),
    updateTable: jest.fn(() => makeUpdateChain()),
    deleteFrom: jest.fn(() => makeDeleteChain()),
  }

  const em = {
    getKysely: jest.fn(() => kysely),
    nativeUpdate: jest.fn(async () => 1),
    findOne: jest.fn(async () => null),
    fork: jest.fn(),
  }
  em.fork.mockReturnValue(em)

  return { em: em as unknown as EntityManager, rawEm: em, kysely, updates, deletes, selectWheres }
}

describe('ActionLogService stripped_at and stripForResources', () => {
  it('enforces strippedAt: null in claimForUndo, claimForRedo, and findByUndoToken', async () => {
    const { em, rawEm } = createMockEm()
    const service = new ActionLogService(em)

    await service.claimForUndo('log-1')
    expect(rawEm.nativeUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'log-1', executionState: 'done', strippedAt: null, deletedAt: null }),
      { executionState: 'undoing' },
    )

    await service.claimForRedo('log-2')
    expect(rawEm.nativeUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'log-2', executionState: 'undone', strippedAt: null, deletedAt: null }),
      { executionState: 'redone', undoToken: null },
    )

    await service.findByUndoToken('tok-1')
    expect(rawEm.findOne).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ undoToken: 'tok-1', strippedAt: null, deletedAt: null }),
    )
  })

  it('strips non-undoing rows while counting undoing rows as pending', async () => {
    const { em, updates } = createMockEm({
      selectPages: [
        [
          { id: 'log-1', execution_state: 'done', resource_id: PERSON_ID, parent_resource_id: null, related_resource_id: null },
          { id: 'log-2', execution_state: 'undoing', resource_id: null, parent_resource_id: PERSON_ID, related_resource_id: null },
        ],
      ],
      updatedIds: [['log-1']],
    })
    const service = new ActionLogService(em)
    const result = await service.stripForResources(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      [{ entityType: 'customers:customer_entity', recordId: PERSON_ID, organizationId: ORG_ID }],
    )

    expect(result.stripped).toBe(1)
    expect(result.pending).toBe(1)
    expect(result.pendingRefs).toEqual([
      { entityType: 'customers:customer_entity', recordId: PERSON_ID, organizationId: ORG_ID },
    ])
    expect(updates).toHaveLength(1)
    expect(updates[0].set).toMatchObject({
      command_payload: null,
      snapshot_before: null,
      snapshot_after: null,
      changes_json: null,
      context_json: null,
      undo_token: null,
    })
  })

  it.each(['undoing', 'redoing'])('reports a row that starts %s between the read and update as pending', async (executionState) => {
    const row = { id: 'log-1', resource_id: PERSON_ID, parent_resource_id: null, related_resource_id: null }
    const { em, updates } = createMockEm({
      selectPages: [[{ ...row, execution_state: 'done' }], [{ ...row, execution_state: executionState }]],
      updatedIds: [[]],
    })
    const ref = { entityType: 'customers:customer_entity', recordId: PERSON_ID, organizationId: ORG_ID }
    const result = await new ActionLogService(em).stripForResources(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      [ref],
    )

    expect(result).toEqual({ stripped: 0, pending: 1, pendingRefs: [ref] })
    expect(updates[0].wheres).toContainEqual(['execution_state', 'not in', ['undoing', 'redoing']])
  })

  it('skips refs outside the authorized organization scope (fail closed)', async () => {
    const { em, kysely } = createMockEm()
    const service = new ActionLogService(em)
    const result = await service.stripForResources(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      [{ entityType: 'customers:customer_entity', recordId: PERSON_ID, organizationId: OTHER_ORG_ID }],
    )

    expect(result).toEqual({ stripped: 0, pending: 0, pendingRefs: [] })
    expect(kysely.selectFrom).not.toHaveBeenCalled()
  })

  it('retries undoing rows in auditLogsPrivacyHandler.postErase and returns remaining refs in pending', async () => {
    const stripForResources = jest
      .fn()
      .mockResolvedValueOnce({
        stripped: 1,
        pending: 1,
        pendingRefs: [{ entityType: 'customers:customer_entity', recordId: PERSON_ID, organizationId: ORG_ID }],
      })
      .mockResolvedValueOnce({
        stripped: 1,
        pending: 0,
        pendingRefs: [],
      })
    const countStrippableForResources = jest.fn(async () => 2)
    const sleep = jest.fn(async () => undefined)
    const handler = createAuditLogsPrivacyHandler(
      { stripForResources, countStrippableForResources } as unknown as ActionLogService,
      { sleep, retryAttempts: 3, retryDelayMs: 1 },
    )

    const dryRun = await handler.postErase(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        mode: 'anonymize',
        subjects: [{ kind: 'customers:person', id: PERSON_ID }],
        touchedRefs: [{ entityType: 'customers:customer_entity', recordId: PERSON_ID, organizationId: ORG_ID }],
        deletedRefs: [],
        anonymizedRefs: [{ entityType: 'customers:customer_entity', recordId: PERSON_ID, organizationId: ORG_ID }],
        filesToDelete: [],
      },
      { dryRun: true, mode: 'anonymize' },
    )
    expect(dryRun.anonymized).toBe(2)
    expect(stripForResources).not.toHaveBeenCalled()

    const applied = await handler.postErase(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        mode: 'anonymize',
        subjects: [{ kind: 'customers:person', id: PERSON_ID }],
        touchedRefs: [{ entityType: 'customers:customer_entity', recordId: PERSON_ID, organizationId: ORG_ID }],
        deletedRefs: [],
        anonymizedRefs: [{ entityType: 'customers:customer_entity', recordId: PERSON_ID, organizationId: ORG_ID }],
        filesToDelete: [],
      },
      { dryRun: false, mode: 'anonymize' },
    )
    expect(applied.anonymized).toBe(2)
    expect(applied.pending).toBeNull()
    expect(stripForResources).toHaveBeenCalledTimes(2)
    expect(sleep).toHaveBeenCalledTimes(1)
  })

  it('matches already-marked stripped_at rows with remaining snapshot fields and preserves stripped_at via coalesce', async () => {
    const { em, selectWheres, updates } = createMockEm({
      selectPages: [
        [
          {
            id: 'log-cred-stripped',
            execution_state: 'done',
            resource_id: PERSON_ID,
            parent_resource_id: null,
            related_resource_id: null,
          },
        ],
      ],
      updatedIds: [['log-cred-stripped']],
    })
    const service = new ActionLogService(em)
    const result = await service.stripForResources(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      [{ entityType: 'customers:customer_entity', recordId: PERSON_ID, organizationId: ORG_ID }],
    )

    expect(result.stripped).toBe(1)
    // Filter must NOT exclude rows that already carry stripped_at from earlier credential cleanup
    const hasStrippedAtNullWhere = selectWheres.some(
      (args) => args[0] === 'action_logs.stripped_at' && args[1] === 'is' && args[2] === null,
    )
    expect(hasStrippedAtNullWhere).toBe(false)
    // Snapshot/context clearing runs and uses coalesce(stripped_at, now)
    expect(updates).toHaveLength(1)
    expect(updates[0].set.snapshot_before).toBeNull()
    expect(updates[0].set.context_json).toBeNull()
    expect(updates[0].set.stripped_at).toBeDefined()
  })

  it('partitions org-scoped refs and null-scope refs into exact organization filters', async () => {
    const secondId = '55555555-5555-4555-8555-555555555555'
    const { em, selectWheres } = createMockEm({
      selectPages: [[], []],
    })
    const service = new ActionLogService(em)
    await service.stripForResources(
      { tenantId: TENANT_ID, organizationId: null },
      [
        { entityType: 'customers:customer_entity', recordId: PERSON_ID, organizationId: ORG_ID },
        { entityType: 'auth:user', recordId: secondId, organizationId: null },
      ],
    )

    const orgExact = selectWheres.some(
      (args) => args[0] === 'action_logs.organization_id' && args[1] === '=' && args[2] === ORG_ID,
    )
    const orgNull = selectWheres.some(
      (args) => args[0] === 'action_logs.organization_id' && args[1] === 'is' && args[2] === null,
    )
    expect(orgExact).toBe(true)
    expect(orgNull).toBe(true)
  })

  it('enforces strippedAt: null in latestUndoableForActor, latestUndoableForResource, and latestUndoneForActor and skips stripped rows', async () => {
    const actorId = '66666666-6666-4666-8666-666666666666'
    const apiKeyId = '77777777-7777-4777-8777-777777777777'
    const apiKeySubject = `api_key:${apiKeyId}`
    const strippedAt = new Date('2026-12-10T10:00:00.000Z')

    const { service } = buildActionLogQueryHarness([
      {
        id: 'log-done-stripped',
        actorUserId: actorId,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceKind: 'customers.person',
        resourceId: PERSON_ID,
        executionState: 'done',
        undoToken: 'tok-stripped',
        strippedAt,
        deletedAt: null,
        createdAt: new Date('2026-12-10T12:00:00.000Z'),
        updatedAt: new Date('2026-12-10T12:00:00.000Z'),
      },
      {
        id: 'log-done-active',
        actorUserId: actorId,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceKind: 'customers.person',
        resourceId: PERSON_ID,
        executionState: 'done',
        undoToken: 'tok-active',
        strippedAt: null,
        deletedAt: null,
        createdAt: new Date('2026-12-10T11:00:00.000Z'),
        updatedAt: new Date('2026-12-10T11:00:00.000Z'),
      },
      {
        id: 'log-undone-stripped',
        actorUserId: actorId,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceKind: 'customers.person',
        resourceId: PERSON_ID,
        executionState: 'undone',
        undoToken: null,
        strippedAt,
        deletedAt: null,
        createdAt: new Date('2026-12-10T12:05:00.000Z'),
        updatedAt: new Date('2026-12-10T12:05:00.000Z'),
      },
      {
        id: 'log-undone-active',
        actorUserId: actorId,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceKind: 'customers.person',
        resourceId: PERSON_ID,
        executionState: 'undone',
        undoToken: null,
        strippedAt: null,
        deletedAt: null,
        createdAt: new Date('2026-12-10T11:05:00.000Z'),
        updatedAt: new Date('2026-12-10T11:05:00.000Z'),
      },
      {
        id: 'log-apikey-undone-stripped',
        actorUserId: apiKeyId,
        contextJson: { actorSubject: apiKeySubject },
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceKind: 'customers.person',
        resourceId: PERSON_ID,
        executionState: 'undone',
        undoToken: null,
        strippedAt,
        deletedAt: null,
        createdAt: new Date('2026-12-10T12:10:00.000Z'),
        updatedAt: new Date('2026-12-10T12:10:00.000Z'),
      },
      {
        id: 'log-apikey-undone-active',
        actorUserId: apiKeyId,
        contextJson: { actorSubject: apiKeySubject },
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        resourceKind: 'customers.person',
        resourceId: PERSON_ID,
        executionState: 'undone',
        undoToken: null,
        strippedAt: null,
        deletedAt: null,
        createdAt: new Date('2026-12-10T11:10:00.000Z'),
        updatedAt: new Date('2026-12-10T11:10:00.000Z'),
      },
    ])

    const latestActor = await service.latestUndoableForActor(actorId, { tenantId: TENANT_ID, organizationId: ORG_ID })
    expect(latestActor?.id).toBe('log-done-active')

    const latestResource = await service.latestUndoableForResource({
      actorUserId: actorId,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      resourceKind: 'customers.person',
      resourceId: PERSON_ID,
    })
    expect(latestResource?.id).toBe('log-done-active')

    const latestUndone = await service.latestUndoneForActor(actorId, { tenantId: TENANT_ID, organizationId: ORG_ID })
    expect(latestUndone?.id).toBe('log-undone-active')

    const latestApiKeyUndone = await service.latestUndoneForActor(apiKeySubject, {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    expect(latestApiKeyUndone?.id).toBe('log-apikey-undone-active')
  })

  it('excludes stripped rows when listScoped is queried with undoableOnly: true', async () => {
    const selectWheres: Array<unknown[]> = []
    const makeChain = () => {
      const chain: Record<string, any> = {
        selectAll: jest.fn(() => chain),
        select: jest.fn(() => chain),
        clearSelect: jest.fn(() => chain),
        clearOrderBy: jest.fn(() => chain),
        where: jest.fn((...args: unknown[]) => {
          selectWheres.push(args)
          return chain
        }),
        orderBy: jest.fn(() => chain),
        limit: jest.fn(() => chain),
        offset: jest.fn(() => chain),
        execute: jest.fn(async () => []),
        executeTakeFirst: jest.fn(async () => ({ count: '0' })),
      }
      return chain
    }
    const em = {
      getKysely: jest.fn(() => ({ selectFrom: jest.fn(() => makeChain()) })),
      find: jest.fn(async () => []),
    } as unknown as EntityManager

    const service = new ActionLogService(em)
    await service.listScoped(
      { kind: 'tenant', tenantId: TENANT_ID, organizations: { kind: 'some', ids: [ORG_ID] } },
      { undoableOnly: true },
    )

    expect(selectWheres).toContainEqual(['action_logs.undo_token', 'is not', null])
    expect(selectWheres).toContainEqual(['action_logs.stripped_at', 'is', null])
  })

  it('matches related_resource_id, uses org-or-null scoping when ref.organizationId is omitted, chunks >500 refs, and counts strippable rows', async () => {
    const refs = Array.from({ length: 502 }, (_, index) => ({
      entityType: 'customers:customer_entity',
      recordId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    }))
    const { em, kysely, updates } = createMockEm({
      selectPages: [
        [
          {
            id: 'log-related',
            execution_state: 'done',
            resource_id: 'other-record',
            parent_resource_id: null,
            related_resource_id: refs[0].recordId,
          },
        ],
        [],
        [],
      ],
      updatedIds: [['log-related']],
      countValue: 3,
    })

    const service = new ActionLogService(em)
    const count = await service.countStrippableForResources(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      refs,
    )
    expect(count).toBe(6)
    expect(kysely.selectFrom).toHaveBeenCalledTimes(2)

    const stripped = await service.stripForResources(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      refs,
    )
    expect(stripped).toEqual({ stripped: 1, pending: 0, pendingRefs: [] })
    expect(updates).toHaveLength(1)
    expect(updates[0].wheres).toContainEqual(['id', 'in', ['log-related']])
  })
})
