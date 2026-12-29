const invalidateCrudCacheMock = jest.fn(async () => undefined)

jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  invalidateCrudCache: (...args: unknown[]) => invalidateCrudCacheMock(...args),
}))

import { createNotificationService } from '../notificationService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'

function buildDeleteDb(numDeletedRows: number) {
  const wheres: Array<[string, string, unknown]> = []
  let table: string | null = null
  const chain = {
    where: jest.fn((col: string, op: string, value: unknown) => {
      wheres.push([col, op, value])
      return chain
    }),
    executeTakeFirst: jest.fn(async () => ({ numDeletedRows })),
  }
  const db = {
    deleteFrom: jest.fn((name: string) => {
      table = name
      return chain
    }),
  }
  return { db, wheres, getTable: () => table, chain }
}

describe('notification service deleteByGroupKey', () => {
  beforeEach(() => {
    invalidateCrudCacheMock.mockClear()
  })

  it('deletes matching notifications scoped to tenant, organization, type, and groupKey and invalidates cache', async () => {
    const { db, wheres, getTable } = buildDeleteDb(3)
    const em = {
      fork: jest.fn(),
      getKysely: jest.fn(() => db),
    }
    em.fork.mockReturnValue(em)
    const container = { resolve: jest.fn() }

    const service = createNotificationService({
      eventBus: { emit: jest.fn() },
      em: em as never,
      container: container as never,
    })

    const deleted = await service.deleteByGroupKey!(
      'agent_orchestrator.run.review_requested',
      'agent_orchestrator.run.review_requested:support.policy_check',
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )

    expect(deleted).toBe(3)
    expect(getTable()).toBe('notifications')
    expect(wheres).toEqual([
      ['type', '=', 'agent_orchestrator.run.review_requested'],
      ['group_key', '=', 'agent_orchestrator.run.review_requested:support.policy_check'],
      ['tenant_id', '=', TENANT_ID],
      ['organization_id', '=', ORG_ID],
    ])
    expect(invalidateCrudCacheMock).toHaveBeenCalledWith(
      container,
      'notifications.notification',
      { id: undefined, tenantId: TENANT_ID, organizationId: ORG_ID },
      TENANT_ID,
      'deleted',
    )
  })

  it('scopes to organization_id IS NULL when organizationId is null', async () => {
    const { db, wheres } = buildDeleteDb(1)
    const em = { fork: jest.fn(), getKysely: jest.fn(() => db) }
    em.fork.mockReturnValue(em)

    const service = createNotificationService({ eventBus: { emit: jest.fn() }, em: em as never })

    const deleted = await service.deleteByGroupKey!(
      'agent_orchestrator.run.not_applicable',
      'agent_orchestrator.run.not_applicable:agent.a',
      { tenantId: TENANT_ID, organizationId: null },
    )

    expect(deleted).toBe(1)
    expect(wheres).toEqual([
      ['type', '=', 'agent_orchestrator.run.not_applicable'],
      ['group_key', '=', 'agent_orchestrator.run.not_applicable:agent.a'],
      ['tenant_id', '=', TENANT_ID],
      ['organization_id', 'is', null],
    ])
  })

  it('short-circuits without touching the database when type or groupKey is blank', async () => {
    const { db } = buildDeleteDb(0)
    const em = { fork: jest.fn(), getKysely: jest.fn(() => db) }
    em.fork.mockReturnValue(em)

    const service = createNotificationService({ eventBus: { emit: jest.fn() }, em: em as never })

    expect(await service.deleteByGroupKey!('', 'group-1', { tenantId: TENANT_ID, organizationId: ORG_ID })).toBe(0)
    expect(await service.deleteByGroupKey!('type-1', '   ', { tenantId: TENANT_ID, organizationId: ORG_ID })).toBe(0)
    expect(db.deleteFrom).not.toHaveBeenCalled()
  })
})
