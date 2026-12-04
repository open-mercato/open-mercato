/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { PackingTask, PickWave } from '../../data/entities'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  emitCrudSideEffects: jest.fn(async () => undefined),
}))

const findOneWithDecryption = jest.fn()
const findWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const WAVE_ID = '55555555-5555-4555-8555-555555555555'
const TASK_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
const OTHER_TASK = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
const SHIPMENT_ID = '77777777-7777-4777-8777-777777777777'
const OTHER_SHIPMENT = '88888888-8888-4888-8888-888888888888'

function createTask(salesShipmentId: string | null, metadata: Record<string, unknown> | null = null) {
  const wave = { id: WAVE_ID, tenantId: TENANT, organizationId: ORG, deletedAt: null }
  const task = {
    id: TASK_ID,
    tenantId: TENANT,
    organizationId: ORG,
    pickWave: { id: WAVE_ID },
    salesShipmentId,
    metadata,
    deletedAt: null,
    updatedAt: new Date('2026-12-04T00:00:00.000Z'),
  }
  const em = {
    flush: jest.fn(async () => undefined),
    fork: jest.fn(),
    transactional: jest.fn(async (callback: (trx: unknown) => Promise<unknown>) => callback(em)),
  }
  em.fork.mockReturnValue(em)
  findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
    if (entity === PickWave && where.id === WAVE_ID) return wave
    if (entity === PackingTask && where.id === TASK_ID) return task
    return null
  })
  findWithDecryption.mockResolvedValue([])
  return { em, task }
}

function ctx(em: { fork: () => unknown }, auth: Record<string, unknown> | null) {
  return {
    auth,
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
    organizationScope: null,
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'dataEngine') return {}
        throw new Error(`unexpected resolve: ${name}`)
      },
    },
  }
}

const input = { id: TASK_ID, tenantId: TENANT, organizationId: ORG, salesShipmentId: SHIPMENT_ID }

describe('wms packing shipment link commands', () => {
  beforeAll(async () => {
    commandRegistry.clear()
    await import('../packing-tasks')
  })

  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset()
  })

  it('rejects an authenticated caller', async () => {
    const store = createTask(null)
    await expect(
      commandRegistry.get('wms.packing-tasks.link-shipment')!.execute(input, ctx(store.em, { sub: 'user' }) as never),
    ).rejects.toMatchObject({ status: 403, body: { error: 'wms.system_only' } })
    expect(store.task.salesShipmentId).toBeNull()
  })

  it('sets the shipment id when the task has none', async () => {
    const store = createTask(null, { linkBlockReason: 'ambiguous_shipment', note: 'keep' })
    const result = await commandRegistry.get('wms.packing-tasks.link-shipment')!.execute(input, ctx(store.em, null) as never)
    expect(result).toEqual({ ok: true, salesShipmentId: SHIPMENT_ID })
    expect(store.task.salesShipmentId).toBe(SHIPMENT_ID)
    expect(store.task.metadata).toEqual({ note: 'keep' })
  })

  it('accepts the same shipment id without writing a new one', async () => {
    const store = createTask(SHIPMENT_ID)
    await commandRegistry.get('wms.packing-tasks.link-shipment')!.execute(input, ctx(store.em, null) as never)
    expect(store.task.salesShipmentId).toBe(SHIPMENT_ID)
    expect(store.em.flush).not.toHaveBeenCalled()
  })

  it('rejects a different shipment id and a shipment already stored on another task', async () => {
    const different = createTask(OTHER_SHIPMENT)
    await expect(
      commandRegistry.get('wms.packing-tasks.link-shipment')!.execute(input, ctx(different.em, null) as never),
    ).rejects.toMatchObject({ status: 409, body: { error: 'shipment_already_linked' } })
    expect(different.task.salesShipmentId).toBe(OTHER_SHIPMENT)

    const taken = createTask(null)
    findWithDecryption.mockResolvedValue([{ id: OTHER_TASK, salesShipmentId: SHIPMENT_ID, deletedAt: null }])
    await expect(
      commandRegistry.get('wms.packing-tasks.link-shipment')!.execute(input, ctx(taken.em, null) as never),
    ).rejects.toMatchObject({ status: 409, body: { error: 'shipment_already_linked' } })
    expect(taken.task.salesShipmentId).toBeNull()
    expect(taken.em.flush).not.toHaveBeenCalled()
  })

  it('lists the task link and shipment ids stored on other live tasks', async () => {
    const store = createTask(null)
    findWithDecryption.mockResolvedValue([
      { id: TASK_ID, salesShipmentId: null, deletedAt: null },
      { id: OTHER_TASK, salesShipmentId: OTHER_SHIPMENT, deletedAt: null },
    ])
    const result = await commandRegistry.get('wms.packing-tasks.shipment-links')!.execute(
      { id: TASK_ID, tenantId: TENANT, organizationId: ORG },
      ctx(store.em, null) as never,
    )
    expect(result).toEqual({ salesShipmentId: null, occupiedShipmentIds: [OTHER_SHIPMENT] })
  })

  it('records a link block only while the task is unlinked', async () => {
    const open = createTask(null)
    await commandRegistry.get('wms.packing-tasks.record-link-block')!.execute(
      { id: TASK_ID, tenantId: TENANT, organizationId: ORG, reason: 'quantity_exceeds_remaining' },
      ctx(open.em, null) as never,
    )
    expect(open.task.metadata).toEqual({ linkBlockReason: 'quantity_exceeds_remaining' })

    const linked = createTask(SHIPMENT_ID, null)
    await commandRegistry.get('wms.packing-tasks.record-link-block')!.execute(
      { id: TASK_ID, tenantId: TENANT, organizationId: ORG, reason: 'ambiguous_shipment' },
      ctx(linked.em, null) as never,
    )
    expect(linked.task.metadata).toBeNull()
    expect(linked.task.salesShipmentId).toBe(SHIPMENT_ID)
  })
})
