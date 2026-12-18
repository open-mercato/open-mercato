import type { EntityManager } from '@mikro-orm/postgresql'
import { ActionLogService } from '../actionLogService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const CUTOFF = new Date('2026-09-01T00:00:00.000Z')

function createPruneMockEm(options: {
  rows?: Array<{ id: string }>
  deleteRows?: number
} = {}) {
  const rows = options.rows ?? []
  const selectCalls: Array<{ wheres: Array<unknown[]>; limit?: number }> = []
  const deleteCalls: Array<{ wheres: Array<unknown[]> }> = []

  const makeSelectChain = () => {
    const call: { wheres: Array<unknown[]>; limit?: number } = { wheres: [] }
    selectCalls.push(call)
    const chain: Record<string, jest.Mock> = {
      select: jest.fn(() => chain),
      where: jest.fn((...args: unknown[]) => {
        call.wheres.push(args)
        return chain
      }),
      orderBy: jest.fn(() => chain),
      limit: jest.fn((value: number) => {
        call.limit = value
        return chain
      }),
      execute: jest.fn(async () => rows),
    }
    return chain
  }

  const makeDeleteChain = () => {
    const call: { wheres: Array<unknown[]> } = { wheres: [] }
    deleteCalls.push(call)
    const chain: Record<string, jest.Mock> = {
      where: jest.fn((...args: unknown[]) => {
        call.wheres.push(args)
        return chain
      }),
      executeTakeFirst: jest.fn(async () => {
        const ids = call.wheres.find((w) => w[0] === 'id')?.[2] as string[] | undefined
        return { numDeletedRows: BigInt(options.deleteRows ?? ids?.length ?? 0) }
      }),
    }
    return chain
  }

  const kysely = {
    selectFrom: jest.fn(() => makeSelectChain()),
    deleteFrom: jest.fn(() => makeDeleteChain()),
  }

  const em = {
    getKysely: jest.fn(() => kysely),
  }

  return {
    em: em as unknown as EntityManager,
    kysely,
    selectCalls,
    deleteCalls,
  }
}

describe('ActionLogService.pruneExpiredActionLogs', () => {
  it('returns zero and skips querying when tenantId is missing or limit is non-positive', async () => {
    const { em, kysely } = createPruneMockEm()
    const service = new ActionLogService(em)

    await expect(
      service.pruneExpiredActionLogs({ tenantId: '' }, CUTOFF, { dryRun: false, limit: 100 }),
    ).resolves.toEqual({ deleted: 0, anonymized: 0, done: true })

    await expect(
      service.pruneExpiredActionLogs({ tenantId: TENANT_ID }, CUTOFF, { dryRun: false, limit: 0 }),
    ).resolves.toEqual({ deleted: 0, anonymized: 0, done: true })

    expect(kysely.selectFrom).not.toHaveBeenCalled()
    expect(kysely.deleteFrom).not.toHaveBeenCalled()
  })

  it('excludes undoing and redoing rows on both select and delete while enforcing tenant and org scope', async () => {
    const { em, selectCalls, deleteCalls } = createPruneMockEm({
      rows: [{ id: 'log-1' }, { id: 'log-2' }, { id: 'log-3' }],
      deleteRows: 2,
    })
    const service = new ActionLogService(em)

    const result = await service.pruneExpiredActionLogs(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      CUTOFF,
      { dryRun: false, limit: 2 },
    )

    expect(result).toEqual({ deleted: 2, anonymized: 0, done: false })
    expect(selectCalls).toHaveLength(1)
    expect(selectCalls[0].limit).toBe(3)
    expect(selectCalls[0].wheres).toEqual(
      expect.arrayContaining([
        ['action_logs.tenant_id', '=', TENANT_ID],
        ['action_logs.organization_id', '=', ORG_ID],
        ['action_logs.created_at', '<', CUTOFF],
        ['action_logs.execution_state', 'not in', ['undoing', 'redoing']],
      ]),
    )

    expect(deleteCalls).toHaveLength(1)
    expect(deleteCalls[0].wheres).toEqual(
      expect.arrayContaining([
        ['id', 'in', ['log-1', 'log-2']],
        ['tenant_id', '=', TENANT_ID],
        ['execution_state', 'not in', ['undoing', 'redoing']],
      ]),
    )
  })

  it('skips deletion on dryRun and reports done when candidate count fits within batch limit', async () => {
    const { em, kysely } = createPruneMockEm({
      rows: [{ id: 'log-1' }],
    })
    const service = new ActionLogService(em)

    const result = await service.pruneExpiredActionLogs(
      { tenantId: TENANT_ID },
      CUTOFF,
      { dryRun: true, limit: 5 },
    )

    expect(result).toEqual({ deleted: 1, anonymized: 0, done: true })
    expect(kysely.deleteFrom).not.toHaveBeenCalled()
  })
})
