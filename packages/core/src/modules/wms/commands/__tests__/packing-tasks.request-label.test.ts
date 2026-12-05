/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { PackingTask, PickWave } from '../../data/entities'
import { emitWmsEvent } from '../../events'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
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
const ORG = '22222222-2222-4222-8222-222222222222'
const WAVE_ID = '55555555-5555-4555-8555-555555555555'
const TASK_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
const SHIPMENT_ID = '77777777-7777-4777-8777-777777777777'
const ORDER_ID = '99999999-9999-4999-8999-999999999999'
const WAREHOUSE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const REQUEST_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const OTHER_REQUEST = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

const emitWmsEventMock = jest.mocked(emitWmsEvent)

function createTask(overrides: Record<string, unknown> = {}) {
  const wave = { id: WAVE_ID, tenantId: TENANT, organizationId: ORG, deletedAt: null }
  const task = {
    id: TASK_ID,
    tenantId: TENANT,
    organizationId: ORG,
    pickWave: { id: WAVE_ID },
    warehouse: { id: WAREHOUSE_ID },
    salesOrderId: ORDER_ID,
    salesShipmentId: SHIPMENT_ID,
    status: 'done',
    labelStatus: 'none',
    labelRequestId: null as string | null,
    deletedAt: null,
    updatedAt: new Date('2026-12-04T00:00:00.000Z'),
    ...overrides,
  }
  const em = {
    flush: jest.fn(async () => undefined),
    fork: jest.fn(),
    persist: jest.fn(),
    transactional: jest.fn(async (callback: (trx: unknown) => Promise<unknown>) => callback(em)),
  }
  em.fork.mockReturnValue(em)
  findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
    if (entity === PickWave && where.id === WAVE_ID) return wave
    if (entity === PackingTask && where.id === TASK_ID) return task
    return null
  })
  return { em, task }
}

function ctx(em: { fork: () => unknown }, auth: Record<string, unknown> | null, enabled = true) {
  return {
    auth,
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
    organizationScope: null,
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'dataEngine') return {}
        if (name === 'featureTogglesService') {
          return { getBoolConfig: async () => ({ ok: true, value: enabled }) }
        }
        throw new Error(`unexpected resolve: ${name}`)
      },
    },
  }
}

const input = { id: TASK_ID, tenantId: TENANT, organizationId: ORG }

describe('wms packing label commands', () => {
  beforeAll(async () => {
    commandRegistry.clear()
    await import('../packing-tasks')
  })

  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset()
    emitWmsEventMock.mockClear()
  })

  it('stores a new request id and emits once when the toggle is on', async () => {
    const store = createTask()
    const result = await commandRegistry.get('wms.packing-tasks.request-label')!.execute(
      input,
      ctx(store.em, null) as never,
    )
    expect(result).toMatchObject({ ok: true, labelStatus: 'requested' })
    expect(result.labelRequestId).toEqual(expect.any(String))
    expect(store.task.labelStatus).toBe('requested')
    expect(store.task.labelRequestId).toBe(result.labelRequestId)
    expect(emitWmsEventMock).toHaveBeenCalledTimes(1)
    expect(emitWmsEventMock).toHaveBeenCalledWith('wms.packing.label_requested', {
      packingTaskId: TASK_ID,
      labelRequestId: result.labelRequestId,
      salesOrderId: ORDER_ID,
      salesShipmentId: SHIPMENT_ID,
      warehouseId: WAREHOUSE_ID,
      tenantId: TENANT,
      organizationId: ORG,
    })
  })

  it('replays the stored id from requested or printed and does not emit again', async () => {
    const requested = createTask({ labelStatus: 'requested', labelRequestId: REQUEST_ID })
    const replay = await commandRegistry.get('wms.packing-tasks.request-label')!.execute(
      input,
      ctx(requested.em, null) as never,
    )
    expect(replay).toEqual({ ok: true, labelStatus: 'requested', labelRequestId: REQUEST_ID })
    expect(requested.em.flush).not.toHaveBeenCalled()
    expect(emitWmsEventMock).not.toHaveBeenCalled()

    const printed = createTask({ labelStatus: 'printed', labelRequestId: REQUEST_ID, status: 'shipped' })
    const again = await commandRegistry.get('wms.packing-tasks.request-label')!.execute(
      input,
      ctx(printed.em, null) as never,
    )
    expect(again).toEqual({ ok: true, labelStatus: 'requested', labelRequestId: REQUEST_ID })
    expect(printed.task.labelStatus).toBe('printed')
    expect(printed.em.flush).not.toHaveBeenCalled()
  })

  it('replaces a failed request id and emits the new one', async () => {
    const store = createTask({ labelStatus: 'failed', labelRequestId: REQUEST_ID })
    const result = await commandRegistry.get('wms.packing-tasks.request-label')!.execute(
      input,
      ctx(store.em, null) as never,
    )
    expect(result.labelRequestId).not.toBe(REQUEST_ID)
    expect(store.task.labelStatus).toBe('requested')
    expect(emitWmsEventMock).toHaveBeenCalledWith(
      'wms.packing.label_requested',
      expect.objectContaining({ labelRequestId: result.labelRequestId }),
    )
  })

  it('leaves label status unchanged when the toggle is off or the shipment is missing', async () => {
    const disabled = createTask()
    await expect(
      commandRegistry.get('wms.packing-tasks.request-label')!.execute(input, ctx(disabled.em, null, false) as never),
    ).rejects.toMatchObject({ status: 409, body: { error: 'label_integration_disabled' } })
    expect(disabled.task.labelStatus).toBe('none')
    expect(disabled.em.flush).not.toHaveBeenCalled()
    expect(emitWmsEventMock).not.toHaveBeenCalled()

    const unlinked = createTask({ salesShipmentId: null })
    await expect(
      commandRegistry.get('wms.packing-tasks.request-label')!.execute(input, ctx(unlinked.em, null) as never),
    ).rejects.toMatchObject({ status: 409, body: { error: 'shipment_link_missing' } })
    expect(unlinked.task.labelStatus).toBe('none')

    const open = createTask({ status: 'in_progress' })
    await expect(
      commandRegistry.get('wms.packing-tasks.request-label')!.execute(input, ctx(open.em, null) as never),
    ).rejects.toMatchObject({ status: 409, body: { error: 'label_requires_packed' } })
    expect(open.em.flush).not.toHaveBeenCalled()
  })

  it('records printed or failed only for the current request id', async () => {
    const printed = createTask({ labelStatus: 'requested', labelRequestId: REQUEST_ID, status: 'done' })
    const printedResult = await commandRegistry.get('wms.packing-tasks.mark-label-printed')!.execute(
      { ...input, labelRequestId: REQUEST_ID },
      ctx(printed.em, null) as never,
    )
    expect(printedResult).toEqual({ ok: true, labelStatus: 'printed' })
    expect(printed.task.status).toBe('done')

    const stale = createTask({ labelStatus: 'requested', labelRequestId: REQUEST_ID })
    const ignored = await commandRegistry.get('wms.packing-tasks.mark-label-failed')!.execute(
      { ...input, labelRequestId: OTHER_REQUEST },
      ctx(stale.em, null) as never,
    )
    expect(ignored).toEqual({ ok: true, labelStatus: 'requested' })
    expect(stale.task.labelRequestId).toBe(REQUEST_ID)
    expect(stale.em.flush).not.toHaveBeenCalled()

    const failed = createTask({ labelStatus: 'requested', labelRequestId: REQUEST_ID, status: 'shipped' })
    const failedResult = await commandRegistry.get('wms.packing-tasks.mark-label-failed')!.execute(
      { ...input, labelRequestId: REQUEST_ID },
      ctx(failed.em, null) as never,
    )
    expect(failedResult).toEqual({ ok: true, labelStatus: 'failed' })
    expect(failed.task.status).toBe('shipped')

    const alreadyFailed = createTask({ labelStatus: 'failed', labelRequestId: REQUEST_ID })
    await commandRegistry.get('wms.packing-tasks.mark-label-failed')!.execute(
      { ...input, labelRequestId: REQUEST_ID },
      ctx(alreadyFailed.em, null) as never,
    )
    expect(alreadyFailed.em.flush).not.toHaveBeenCalled()

    await expect(
      commandRegistry.get('wms.packing-tasks.mark-label-printed')!.execute(
        { ...input, labelRequestId: REQUEST_ID },
        ctx(createTask().em, { sub: 'user' }) as never,
      ),
    ).rejects.toMatchObject({ status: 403, body: { error: 'wms.system_only' } })
  })
})
