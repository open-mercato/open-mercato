/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { PackingTask, PackingTaskLine, PickWave } from '../../data/entities'
import { emitWmsEvent } from '../../events'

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
  emitCrudUndoSideEffects: jest.fn(async () => undefined),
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
const ORG = '22222222-2222-4222-8222-222222222222'
const WAREHOUSE_ID = '33333333-3333-4333-8333-333333333333'
const PACK_LOCATION_ID = '44444444-4444-4444-8444-444444444444'
const WAVE_ID = '55555555-5555-4555-8555-555555555555'
const ORDER_ID = '66666666-6666-4666-8666-666666666666'
const TASK_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
const LINE_A = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'
const LINE_B = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2'
const LINE_DELETED = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'
const USER_ID = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1'
const VARIANT_A = '99999999-9999-4999-8999-999999999991'
const VARIANT_B = '99999999-9999-4999-8999-999999999992'
const PICK_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const PICK_B = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'

function createStore(status = 'open') {
  const wave = {
    id: WAVE_ID,
    tenantId: TENANT,
    organizationId: ORG,
    deletedAt: null,
    status: 'in_progress',
  }
  const balance = { id: 'balance-1', quantityOnHand: '5', quantityAllocated: '5', quantityReserved: '0' }
  const task = {
    id: TASK_ID,
    tenantId: TENANT,
    organizationId: ORG,
    pickWave: { id: WAVE_ID },
    warehouse: { id: WAREHOUSE_ID },
    salesOrderId: ORDER_ID,
    salesShipmentId: null as string | null,
    packLocationId: PACK_LOCATION_ID,
    status,
    labelStatus: 'none',
    labelRequestId: null as string | null,
    deletedAt: null,
    updatedAt: new Date('2026-12-04T00:00:00.000Z'),
  }
  const lines = [
    {
      id: LINE_B,
      packingTask: { id: TASK_ID },
      pickTaskId: PICK_B,
      catalogVariantId: VARIANT_B,
      lotId: null,
      serialNumber: 'SER-1',
      quantityPicked: '1',
      quantityPacked: '0',
      deletedAt: null,
    },
    {
      id: LINE_A,
      packingTask: { id: TASK_ID },
      pickTaskId: PICK_A,
      catalogVariantId: VARIANT_A,
      lotId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
      serialNumber: null,
      quantityPicked: '2.5',
      quantityPacked: '0',
      deletedAt: null,
    },
    {
      id: LINE_DELETED,
      packingTask: { id: TASK_ID },
      pickTaskId: PICK_A,
      catalogVariantId: VARIANT_A,
      lotId: null,
      serialNumber: null,
      quantityPicked: '9',
      quantityPacked: '0',
      deletedAt: new Date('2026-12-04T00:00:00.000Z'),
    },
  ]
  const em = {
    persist: jest.fn(),
    create: jest.fn(),
    flush: jest.fn(async () => undefined),
    fork: jest.fn(),
    transactional: jest.fn(async (callback: (trx: unknown) => Promise<unknown>) => callback(em)),
  }
  em.fork.mockReturnValue(em)

  findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
    if (entity === PickWave && where.id === WAVE_ID && where.deletedAt == null) return wave
    if (entity === PackingTask && where.id === TASK_ID && where.deletedAt == null) return task
    return null
  })
  findWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown> = {}) => {
    if (entity !== PackingTaskLine) return []
    return lines.filter((line) => {
      if (where.deletedAt == null && line.deletedAt != null) return false
      const taskId = typeof line.packingTask === 'string' ? line.packingTask : line.packingTask.id
      return taskId === where.packingTask
    })
  })

  return { em, wave, task, lines, balance }
}

function createCtx(em: ReturnType<typeof createStore>['em'], grants: string[]) {
  return {
    auth: { sub: USER_ID, tenantId: TENANT, orgId: ORG },
    selectedOrganizationId: ORG,
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'dataEngine') return {}
        if (name === 'rbacService') {
          return {
            userHasAllFeatures: async (_userId: string, required: string[]) =>
              required.every((feature) => grants.includes(feature)),
          }
        }
        throw new Error(`unexpected resolve: ${name}`)
      },
    },
  }
}

function scoped(extra: Record<string, unknown> = {}) {
  return { tenantId: TENANT, organizationId: ORG, id: TASK_ID, ...extra }
}

describe('packing task start and complete', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../packing-tasks')
  })

  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset()
    ;(emitWmsEvent as jest.Mock).mockClear()
  })

  it('starts an open task and refuses any other status', async () => {
    const store = createStore()
    const start = commandRegistry.get('wms.packing-tasks.start')!
    await start.execute(scoped(), createCtx(store.em, ['wms.manage_packing']) as never)
    expect(store.task.status).toBe('in_progress')
    expect(store.em.persist).not.toHaveBeenCalled()
    expect(emitWmsEvent).not.toHaveBeenCalled()

    await expect(
      start.execute(scoped(), createCtx(store.em, ['wms.manage_packing']) as never),
    ).rejects.toMatchObject({ status: 409, body: { error: 'packing_not_open' } })
  })

  it('completes an in-progress task without moving stock', async () => {
    const store = createStore('in_progress')
    const complete = commandRegistry.get('wms.packing-tasks.complete')!
    expect(complete.isUndoable).toBe(false)
    expect(complete.undo).toBeUndefined()

    const result = await complete.execute(scoped(), createCtx(store.em, ['wms.manage_packing']) as never)
    expect(result).toEqual({ ok: true, status: 'done' })
    expect(store.task.status).toBe('done')
    expect(store.task.salesShipmentId).toBeNull()
    expect(store.lines.find((line) => line.id === LINE_A)?.quantityPacked).toBe('2.5')
    expect(store.lines.find((line) => line.id === LINE_B)?.quantityPacked).toBe('1')
    expect(store.lines.find((line) => line.id === LINE_DELETED)?.quantityPacked).toBe('0')
    expect(store.balance).toEqual({ id: 'balance-1', quantityOnHand: '5', quantityAllocated: '5', quantityReserved: '0' })
    expect(store.em.persist).not.toHaveBeenCalled()
    expect(store.em.create).not.toHaveBeenCalled()
    expect(emitWmsEvent).toHaveBeenCalledWith('wms.packing.completed', {
      packingTaskId: TASK_ID,
      pickWaveId: WAVE_ID,
      warehouseId: WAREHOUSE_ID,
      salesOrderId: ORDER_ID,
      packLocationId: PACK_LOCATION_ID,
      lines: [
        {
          packingTaskLineId: LINE_A,
          pickTaskId: PICK_A,
          catalogVariantId: VARIANT_A,
          lotId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
          serialNumber: null,
          quantity: '2.5',
        },
        {
          packingTaskLineId: LINE_B,
          pickTaskId: PICK_B,
          catalogVariantId: VARIANT_B,
          lotId: null,
          serialNumber: 'SER-1',
          quantity: '1',
        },
      ],
      tenantId: TENANT,
      organizationId: ORG,
    })

    await expect(
      complete.execute(scoped(), createCtx(store.em, ['wms.manage_packing']) as never),
    ).rejects.toMatchObject({ status: 409, body: { error: 'packing_not_in_progress' } })
    expect(emitWmsEvent).toHaveBeenCalledTimes(1)
  })

  it('refuses complete before start and refuses a packed quantity', async () => {
    const store = createStore('open')
    const complete = commandRegistry.get('wms.packing-tasks.complete')!
    await expect(
      complete.execute(scoped(), createCtx(store.em, ['wms.manage_packing']) as never),
    ).rejects.toMatchObject({ status: 409, body: { error: 'packing_not_in_progress' } })
    await expect(
      complete.execute(scoped({ quantityPacked: '1' }), createCtx(store.em, ['wms.manage_packing']) as never),
    ).rejects.toMatchObject({ status: 422, body: { error: 'packing_quantity_not_accepted' } })
    expect(store.task.status).toBe('open')
    expect(store.em.flush).not.toHaveBeenCalled()
    expect(emitWmsEvent).not.toHaveBeenCalled()
  })

  it('returns 404 for a missing task and 403 without the packing feature', async () => {
    const store = createStore()
    const start = commandRegistry.get('wms.packing-tasks.start')!
    await expect(
      start.execute(
        { ...scoped(), id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' },
        createCtx(store.em, ['wms.manage_packing']) as never,
      ),
    ).rejects.toMatchObject({ status: 404, body: { error: 'Packing task not found.' } })
    await expect(
      start.execute(scoped(), createCtx(store.em, ['wms.view']) as never),
    ).rejects.toMatchObject({ status: 403 })
    expect(store.em.flush).not.toHaveBeenCalled()
  })
})
