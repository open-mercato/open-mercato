/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { PutawayTask } from '../../data/entities'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  emitCrudSideEffects: jest.fn(async () => undefined),
}))

jest.mock('../../events', () => ({
  emitWmsEvent: jest.fn(async () => undefined),
}))

const findOneWithDecryption = jest.fn()
const findWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT = '33333333-3333-4333-8333-333333333333'
const ORG = '22222222-2222-4222-8222-222222222222'
const TASK_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ACTOR_USER_ID = '99999999-9999-4999-8999-999999999999'
const TENANT_USER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const FOREIGN_USER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const UNKNOWN_USER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

type UserRow = { id: string; tenantId: string; deletedAt: Date | null }

const USERS: UserRow[] = [
  { id: TENANT_USER_ID, tenantId: TENANT, deletedAt: null },
  { id: FOREIGN_USER_ID, tenantId: OTHER_TENANT, deletedAt: null },
]

function createEm() {
  const em = {
    flush: jest.fn(async () => undefined),
    fork: jest.fn(),
    transactional: jest.fn(),
  }
  em.fork.mockReturnValue(em)
  em.transactional.mockImplementation(
    async (cb: (trx: typeof em) => Promise<unknown>) => cb(em),
  )
  return em
}

function createCtx(em: ReturnType<typeof createEm>) {
  return {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'dataEngine') return {}
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        throw new Error(`Unexpected resolve: ${name}`)
      },
    },
    auth: { sub: ACTOR_USER_ID, tenantId: TENANT, orgId: ORG },
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
  }
}

function openTask() {
  return {
    id: TASK_ID,
    tenantId: TENANT,
    organizationId: ORG,
    status: 'open',
    assignedTo: null as string | null,
    updatedAt: new Date('2026-08-01T00:00:00.000Z'),
    deletedAt: null,
  }
}

function mockLookups(task: ReturnType<typeof openTask>) {
  findOneWithDecryption.mockImplementation(
    async (_em: unknown, entity: unknown, where: Partial<UserRow>) => {
      if (entity === PutawayTask) return task
      if (entity === User) {
        return USERS.find((row) =>
          row.id === where.id && row.tenantId === where.tenantId && row.deletedAt === null,
        ) ?? null
      }
      return null
    },
  )
}

async function assign(assignedTo: string) {
  const em = createEm()
  const task = openTask()
  mockLookups(task)
  const handler = commandRegistry.get('wms.putaway-tasks.assign')
  const run = handler!.execute(
    { organizationId: ORG, tenantId: TENANT, id: TASK_ID, assignedTo },
    createCtx(em) as never,
  )
  return { em, task, run }
}

describe('wms.putaway-tasks.assign — assignee must be a user of the task tenant', () => {
  beforeAll(async () => {
    await import('../putaway')
  })

  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset()
  })

  it('rejects an assignee id that matches no user', async () => {
    const { em, task, run } = await assign(UNKNOWN_USER_ID)
    await expect(run).rejects.toMatchObject({
      status: 400,
      body: { error: 'putaway_assignee_not_found' },
    })
    expect(task.assignedTo).toBeNull()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('rejects a user that belongs to another tenant', async () => {
    const { em, task, run } = await assign(FOREIGN_USER_ID)
    await expect(run).rejects.toMatchObject({
      status: 400,
      body: { error: 'putaway_assignee_not_found' },
    })
    expect(task.assignedTo).toBeNull()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('assigns a user of the same tenant', async () => {
    const { em, task, run } = await assign(TENANT_USER_ID)
    await expect(run).resolves.toEqual({ taskId: TASK_ID })
    expect(task.assignedTo).toBe(TENANT_USER_ID)
    expect(em.flush).toHaveBeenCalled()
    expect(findOneWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      User,
      { id: TENANT_USER_ID, tenantId: TENANT, deletedAt: null },
      { fields: ['id'] },
      { tenantId: TENANT },
    )
  })

  it('assigns the acting user without a directory lookup', async () => {
    const { task, run } = await assign(ACTOR_USER_ID.toUpperCase())
    await expect(run).resolves.toEqual({ taskId: TASK_ID })
    expect(task.assignedTo).toBe(ACTOR_USER_ID.toUpperCase())
    expect(findOneWithDecryption.mock.calls.some(([, entity]) => entity === User)).toBe(false)
  })
})

describe('wms putaway create commands — assignee must be a user of the tenant', () => {
  const CREATE_COMMANDS = ['wms.putaway-tasks.create', 'wms.putaway-tasks.create-from-balance']
  const REACHED_TRANSACTION = new Error('[internal] transaction reached')

  beforeAll(async () => {
    await import('../putaway')
  })

  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset()
  })

  function create(commandId: string, assignedTo: string) {
    const em = createEm()
    em.transactional.mockRejectedValue(REACHED_TRANSACTION)
    mockLookups(openTask())
    const handler = commandRegistry.get(commandId)
    const run = handler!.execute(
      {
        organizationId: ORG,
        tenantId: TENANT,
        warehouseId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        sourceLocationId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        targetLocationId: 'abababab-abab-4bab-8bab-abababababab',
        catalogVariantId: 'cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd',
        quantity: 1,
        assignedTo,
      },
      createCtx(em) as never,
    )
    return { em, run }
  }

  it.each(CREATE_COMMANDS)('%s rejects an assignee that is not a user of the tenant', async (commandId) => {
    for (const assignedTo of [UNKNOWN_USER_ID, FOREIGN_USER_ID]) {
      const { em, run } = create(commandId, assignedTo)
      await expect(run).rejects.toMatchObject({
        status: 400,
        body: { error: 'putaway_assignee_not_found' },
      })
      expect(em.transactional).not.toHaveBeenCalled()
    }
  })

  it.each(CREATE_COMMANDS)('%s lets a user of the tenant through to the create', async (commandId) => {
    const { run } = create(commandId, TENANT_USER_ID)
    await expect(run).rejects.toBe(REACHED_TRANSACTION)
  })
})
