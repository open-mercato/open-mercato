/** @jest-environment node */

import { emitWmsEvent } from '../../events'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { Asn, PutawayTask, ReceivingLine, Warehouse, WarehouseLocation } from '../../data/entities'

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

const applyInventoryReceiveInTransaction = jest.fn()
const emitInventoryReceiveSideEffects = jest.fn(async () => undefined)

jest.mock('../inventory-actions', () => ({
  applyInventoryReceiveInTransaction: (...args: unknown[]) => applyInventoryReceiveInTransaction(...args),
  emitInventoryReceiveSideEffects: (...args: unknown[]) => emitInventoryReceiveSideEffects(...args),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ASN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const LINE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const WH_ID = '55555555-5555-4555-8555-555555555555'
const LOC_ID = '66666666-6666-4666-8666-666666666666'
const VARIANT_ID = '77777777-7777-4777-8777-777777777777'
const USER_ID = '99999999-9999-4999-8999-999999999999'
const ATTEMPT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

function staleLockRequest(): Request {
  return new Request('http://localhost/api/wms/asns/receive', {
    headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: '2000-01-01T00:00:00.000Z' },
  })
}

function createEm() {
  const em = {
    findOne: jest.fn(),
    create: jest.fn((_entity: unknown, payload: Record<string, unknown>) => ({
      id: `task-${String(payload.serialNumber ?? 'aggregate')}`,
      ...payload,
    })),
    persist: jest.fn(() => ({ flush: jest.fn(async () => undefined) })),
    flush: jest.fn(async () => undefined),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
    fork: jest.fn(),
    transactional: jest.fn(),
    getConnection: jest.fn(() => ({
      execute: jest.fn(async () => []),
    })),
    execute: jest.fn(async (_sql: string, _params?: unknown[]): Promise<unknown[]> => []),
  }
  em.fork.mockReturnValue(em)
  em.transactional.mockImplementation(async (cb: (trx: typeof em) => Promise<unknown>) => cb(em))
  return em
}

function createCtx(em: ReturnType<typeof createEm>, request?: Request) {
  return {
    request,
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'dataEngine') return {}
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        throw new Error(`Unexpected resolve: ${name}`)
      },
    },
    auth: { sub: USER_ID, tenantId: TENANT, orgId: ORG },
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
  }
}

function asn() {
  return {
    id: ASN_ID,
    tenantId: TENANT,
    organizationId: ORG,
    warehouse: { id: WH_ID },
    status: 'in_transit',
    referenceNumber: null,
    updatedAt: new Date('2026-08-01T00:00:00.000Z'),
    deletedAt: null,
  }
}

function line(overrides: Record<string, unknown> = {}) {
  return {
    id: LINE_ID,
    tenantId: TENANT,
    organizationId: ORG,
    asn: ASN_ID,
    catalogVariantId: VARIANT_ID,
    expectedQty: '2',
    receivedQty: '0',
    lotNumber: null,
    serialNumbers: null as string[] | null,
    qcStatus: 'pending',
    targetStagingLocationId: null,
    rejectionReason: null,
    updatedAt: new Date('2026-08-01T00:00:00.000Z'),
    deletedAt: null,
    ...overrides,
  }
}

function receiveInput(overrides: Record<string, unknown> = {}) {
  return {
    organizationId: ORG,
    tenantId: TENANT,
    asnId: ASN_ID,
    lineId: LINE_ID,
    receivedQty: 2,
    targetReceivedQty: 2,
    targetStagingLocationId: LOC_ID,
    qcStatus: 'passed' as const,
    performedBy: USER_ID,
    ...overrides,
  }
}

describe('wms.asns.receive-line serial identity', () => {
  beforeAll(async () => {
    await import('../asn')
  })

  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset()
    applyInventoryReceiveInTransaction.mockReset()
    emitInventoryReceiveSideEffects.mockClear()
    jest.mocked(emitWmsEvent).mockClear()
    applyInventoryReceiveInTransaction.mockImplementation(async (_trx, _ctx, input: { serialNumber?: string }) => ({
      movementId: `mov-${input.serialNumber ?? 'bulk'}`,
      lotId: null,
      balances: [],
    }))
  })

  it.each(['passed', 'failed'] as const)(
    'rejects duplicate serials (%s) before any write, including whitespace variants',
    async (qcStatus) => {
      const em = createEm()
      const ctx = createCtx(em)
      const receivingLine = line()
      findOneWithDecryption.mockResolvedValue(null)

      const handler = commandRegistry.get('wms.asns.receive-line')
      await expect(
        handler!.execute(
          receiveInput({
            qcStatus,
            serialNumbers: ['S1', ' S1 '],
            rejectionReason: qcStatus === 'failed' ? 'damaged' : undefined,
          }),
          ctx as never,
        ),
      ).rejects.toMatchObject({ status: 422, body: { error: 'duplicate_serial' } })

      expect(em.transactional).not.toHaveBeenCalled()
      expect(em.flush).not.toHaveBeenCalled()
      expect(applyInventoryReceiveInTransaction).not.toHaveBeenCalled()
      expect(receivingLine.receivedQty).toBe('0')
      expect(em.create).not.toHaveBeenCalled()
    },
  )

  it('creates one quantity-one putaway task per serial', async () => {
    const em = createEm()
    const ctx = createCtx(em)
    const receivingLine = line()
    findOneWithDecryption.mockImplementation(async (_em, entity, where) => {
      if (entity === Asn) return asn()
      if (entity === ReceivingLine) return receivingLine
      if (entity === Warehouse) return { id: WH_ID, tenantId: TENANT, organizationId: ORG }
      if (entity === WarehouseLocation) {
        return {
          id: (where as { id?: string }).id,
          tenantId: TENANT,
          organizationId: ORG,
          warehouse: { id: WH_ID },
          type: 'staging',
          isActive: true,
        }
      }
      if (entity === PutawayTask) return null
      return null
    })
    findWithDecryption.mockResolvedValue([])

    const handler = commandRegistry.get('wms.asns.receive-line')
    const result = await handler!.execute(
      receiveInput({ serialNumbers: ['S1', 'S2'] }),
      ctx as never,
    )

    expect(applyInventoryReceiveInTransaction).toHaveBeenCalledTimes(2)
    expect(applyInventoryReceiveInTransaction).toHaveBeenNthCalledWith(
      1,
      em,
      expect.anything(),
      expect.objectContaining({ serialNumber: 'S1', quantity: 1 }),
      expect.objectContaining({ catalogVariantId: VARIANT_ID, warehouse: expect.objectContaining({ id: WH_ID }) }),
    )
    expect(applyInventoryReceiveInTransaction).toHaveBeenNthCalledWith(
      2,
      em,
      expect.anything(),
      expect.objectContaining({ serialNumber: 'S2', quantity: 1 }),
      expect.objectContaining({ catalogVariantId: VARIANT_ID, warehouse: expect.objectContaining({ id: WH_ID }) }),
    )
    const tasks = em.create.mock.calls.filter((call) => call[0] === PutawayTask)
    expect(tasks).toHaveLength(2)
    expect(tasks.map((call) => call[1])).toEqual([
      expect.objectContaining({ serialNumber: 'S1', quantity: '1' }),
      expect.objectContaining({ serialNumber: 'S2', quantity: '1' }),
    ])
    expect(result).toEqual(expect.objectContaining({
      putawayTaskIds: ['task-S1', 'task-S2'],
      receivedQty: 2,
    }))
    expect(receivingLine.receivedQty).toBe('2')
    expect(receivingLine.serialNumbers).toEqual(['S1', 'S2'])
  })

  function stubReceiveLookups(
    em: ReturnType<typeof createEm>,
    receivingLine: ReturnType<typeof line>,
  ) {
    findOneWithDecryption.mockImplementation(async (_em, entity, where) => {
      if (entity === Asn) return asn()
      if (entity === ReceivingLine) return receivingLine
      if (entity === Warehouse) return { id: WH_ID, tenantId: TENANT, organizationId: ORG }
      if (entity === WarehouseLocation) {
        return {
          id: (where as { id?: string }).id,
          tenantId: TENANT,
          organizationId: ORG,
          warehouse: { id: WH_ID },
          type: 'staging',
          isActive: true,
        }
      }
      if (entity === PutawayTask) return null
      return null
    })
    findWithDecryption.mockResolvedValue([])
    return em
  }

  it.each(['passed', 'failed'] as const)('reports only the applied %s quantity after a concurrent receipt', async (qcStatus) => {
    const em = createEm()
    const receivingLine = line({ expectedQty: '8', receivedQty: '3' })
    stubReceiveLookups(em, receivingLine)
    const handler = commandRegistry.get('wms.asns.receive-line')!
    const input = receiveInput({
      receivedQty: 3,
      targetReceivedQty: 5,
      qcStatus,
      rejectionReason: qcStatus === 'failed' ? 'Damaged carton' : undefined,
      idempotencyKey: ATTEMPT_ID,
    })

    const result = await handler.execute(input, createCtx(em) as never)

    expect(result).toMatchObject({ receivedQty: 5, appliedQty: 2, attemptReplayed: false })
    expect(receivingLine).toMatchObject({ receivedQty: '5', qcStatus })
    const event = qcStatus === 'passed' ? 'wms.asn.line_received' : 'wms.inventory.receipt_qc_failed'
    expect(emitWmsEvent).toHaveBeenCalledWith(
      event,
      expect.objectContaining({ lineId: LINE_ID, receivedQty: '2' }),
      expect.anything(),
    )
    if (qcStatus === 'passed') {
      expect(applyInventoryReceiveInTransaction.mock.calls[0][2]).toMatchObject({ quantity: 2 })
      expect(em.create).toHaveBeenCalledWith(PutawayTask, expect.objectContaining({ quantity: '2' }))
    } else {
      expect(receivingLine.rejectionReason).toBe('Damaged carton')
      expect(applyInventoryReceiveInTransaction).not.toHaveBeenCalled()
      expect(em.create).not.toHaveBeenCalled()
    }

    const replay = await handler.execute(input, createCtx(em) as never)
    expect(replay).toMatchObject({ receivedQty: 5, appliedQty: 0, attemptReplayed: true })
    expect(jest.mocked(emitWmsEvent).mock.calls.filter(([name]) => name === event)).toHaveLength(1)
    expect(applyInventoryReceiveInTransaction).toHaveBeenCalledTimes(qcStatus === 'passed' ? 1 : 0)
  })

  it('rejects a second receipt of the same serial without writes', async () => {
    const em = createEm()
    const receivingLine = line({
      expectedQty: '4',
      receivedQty: '1',
      serialNumbers: ['S1'],
      qcStatus: 'passed',
    })
    stubReceiveLookups(em, receivingLine)

    const handler = commandRegistry.get('wms.asns.receive-line')
    await expect(
      handler!.execute(
        receiveInput({
          receivedQty: 1,
          targetReceivedQty: 2,
          serialNumbers: ['S1'],
        }),
        createCtx(em) as never,
      ),
    ).rejects.toMatchObject({ status: 422, body: { error: 'duplicate_serial' } })

    expect(applyInventoryReceiveInTransaction).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(em.create).not.toHaveBeenCalled()
    expect(receivingLine.receivedQty).toBe('1')
    expect(receivingLine.serialNumbers).toEqual(['S1'])
  })

  it('appends a later serial without dropping the earlier one', async () => {
    const em = createEm()
    const receivingLine = line({ expectedQty: '4' })
    stubReceiveLookups(em, receivingLine)
    const handler = commandRegistry.get('wms.asns.receive-line')
    const ctx = createCtx(em)

    await handler!.execute(
      receiveInput({ receivedQty: 1, targetReceivedQty: 1, serialNumbers: ['S1'] }),
      ctx as never,
    )
    expect(receivingLine.serialNumbers).toEqual(['S1'])
    expect(receivingLine.receivedQty).toBe('1')

    await handler!.execute(
      receiveInput({ receivedQty: 1, targetReceivedQty: 2, serialNumbers: ['S2'] }),
      ctx as never,
    )

    expect(applyInventoryReceiveInTransaction).toHaveBeenLastCalledWith(
      em,
      expect.anything(),
      expect.objectContaining({ serialNumber: 'S2', quantity: 1 }),
      expect.objectContaining({ catalogVariantId: VARIANT_ID, warehouse: expect.objectContaining({ id: WH_ID }) }),
    )
    expect(receivingLine.receivedQty).toBe('2')
    expect(receivingLine.serialNumbers).toEqual(['S1', 'S2'])
  })

  it.each([
    ['passed', ['S1']],
    ['failed', ['S1']],
    ['failed', ['S1', 'S2', 'S3']],
  ] as const)(
    'rejects a serial count that does not match the received quantity (%s, %j) without writes',
    async (qcStatus, serialNumbers) => {
      const em = createEm()
      const receivingLine = line()
      stubReceiveLookups(em, receivingLine)

      const handler = commandRegistry.get('wms.asns.receive-line')
      await expect(
        handler!.execute(
          receiveInput({
            qcStatus,
            serialNumbers: [...serialNumbers],
            rejectionReason: qcStatus === 'failed' ? 'damaged' : undefined,
          }),
          createCtx(em) as never,
        ),
      ).rejects.toMatchObject({ status: 422, body: { error: 'tracking_required' } })

      expect(em.flush).not.toHaveBeenCalled()
      expect(applyInventoryReceiveInTransaction).not.toHaveBeenCalled()
      expect(receivingLine.receivedQty).toBe('0')
      expect(receivingLine.serialNumbers).toBeNull()
      expect(receivingLine.qcStatus).toBe('pending')
    },
  )

  it('records QC-fail serials when the count matches the received quantity', async () => {
    const em = createEm()
    const receivingLine = line({ expectedQty: '4', receivedQty: '1', serialNumbers: ['S1'], qcStatus: 'failed' })
    stubReceiveLookups(em, receivingLine)

    const handler = commandRegistry.get('wms.asns.receive-line')
    await handler!.execute(
      receiveInput({
        qcStatus: 'failed',
        rejectionReason: 'damaged',
        receivedQty: 2,
        targetReceivedQty: 3,
        serialNumbers: ['S2', 'S3'],
      }),
      createCtx(em) as never,
    )

    expect(applyInventoryReceiveInTransaction).not.toHaveBeenCalled()
    expect(receivingLine.receivedQty).toBe('3')
    expect(receivingLine.serialNumbers).toEqual(['S1', 'S2', 'S3'])
    expect(receivingLine.qcStatus).toBe('failed')
  })

  it('treats a QC-fail retry already at the target quantity as a no-op even with a mismatched serial list', async () => {
    const em = createEm()
    const receivingLine = line({ receivedQty: '2', serialNumbers: ['S1', 'S2'], qcStatus: 'failed' })
    stubReceiveLookups(em, receivingLine)

    const handler = commandRegistry.get('wms.asns.receive-line')
    await handler!.execute(
      receiveInput({
        qcStatus: 'failed',
        rejectionReason: 'damaged',
        serialNumbers: ['S1'],
      }),
      createCtx(em) as never,
    )

    expect(em.flush).not.toHaveBeenCalled()
    expect(receivingLine.receivedQty).toBe('2')
    expect(receivingLine.serialNumbers).toEqual(['S1', 'S2'])
  })

  it('retries an already-received serial pair without a second receipt or aggregate task', async () => {
    const em = createEm()
    const ctx = createCtx(em)
    const receivingLine = line({ receivedQty: '2', serialNumbers: ['S1', 'S2'], qcStatus: 'passed' })
    const byKey = new Map<string, { id: string; quantity: string; status: string; serialNumber: string }>()
    findOneWithDecryption.mockImplementation(async (_em, entity, where) => {
      if (entity === Asn) return asn()
      if (entity === ReceivingLine) return receivingLine
      if (entity === Warehouse) return { id: WH_ID, tenantId: TENANT, organizationId: ORG }
      if (entity === WarehouseLocation) {
        return {
          id: (where as { id?: string }).id,
          tenantId: TENANT,
          organizationId: ORG,
          warehouse: { id: WH_ID },
          type: 'staging',
          isActive: true,
        }
      }
      if (entity === PutawayTask) {
        const putawayKey = (where as { putawayKey?: string }).putawayKey
        if (!putawayKey) return null
        const existing = byKey.get(putawayKey)
        if (existing) return existing
        const created = {
          id: `open-${byKey.size + 1}`,
          quantity: '1',
          status: 'open',
          serialNumber: byKey.size === 0 ? 'S1' : 'S2',
        }
        byKey.set(putawayKey, created)
        return created
      }
      return null
    })

    const handler = commandRegistry.get('wms.asns.receive-line')
    const result = await handler!.execute(
      receiveInput({ serialNumbers: ['S1', 'S2'] }),
      ctx as never,
    )

    expect(applyInventoryReceiveInTransaction).not.toHaveBeenCalled()
    expect(em.create).not.toHaveBeenCalled()
    expect(result).toEqual(expect.objectContaining({
      movementIds: [],
      putawayTaskIds: ['open-1', 'open-2'],
      receivedQty: 2,
    }))
    expect(receivingLine.receivedQty).toBe('2')
  })

  it('rejects an active serial already on hand for the variant before writing', async () => {
    const em = createEm()
    const execute = em.execute
    execute.mockImplementation(async (sql: string) => {
      if (String(sql).includes('quantity_on_hand')) return [{ id: 'balance-active' }]
      return []
    })
    const connectionExecute = jest.fn(async () => [])
    em.getConnection.mockReturnValue({ execute: connectionExecute })
    const receivingLine = line()
    stubReceiveLookups(em, receivingLine)

    const handler = commandRegistry.get('wms.asns.receive-line')
    await expect(
      handler!.execute(
        receiveInput({ receivedQty: 1, targetReceivedQty: 1, serialNumbers: ['SN-X'] }),
        createCtx(em) as never,
      ),
    ).rejects.toMatchObject({ status: 422, body: { error: 'duplicate_serial' } })

    expect(applyInventoryReceiveInTransaction).not.toHaveBeenCalled()
    expect(em.create).not.toHaveBeenCalled()
    expect(receivingLine.receivedQty).toBe('0')
    const lockCall = execute.mock.calls.find((call) => String(call[0]).includes('pg_advisory_xact_lock'))
    expect(lockCall?.[1]).toEqual([
      `wms:active-serial:${ORG}:${TENANT}:${VARIANT_ID}:SN-X`,
    ])
    const balanceCall = execute.mock.calls.find((call) => String(call[0]).includes('quantity_on_hand'))
    expect(String(balanceCall?.[0])).toContain('for update')
    expect(balanceCall?.[1]).toEqual([ORG, TENANT, VARIANT_ID, 'SN-X'])
    expect(
      connectionExecute.mock.calls.some((call: unknown[]) =>
        /pg_advisory_xact_lock|quantity_on_hand/.test(String(call[0])),
      ),
    ).toBe(false)
  })

  it('locks active serials in sorted order inside the receive transaction', async () => {
    const em = createEm()
    const execute = em.execute
    const receivingLine = line({ expectedQty: '2' })
    stubReceiveLookups(em, receivingLine)

    const handler = commandRegistry.get('wms.asns.receive-line')
    await handler!.execute(
      receiveInput({ receivedQty: 2, targetReceivedQty: 2, serialNumbers: ['SN-B', 'SN-A'] }),
      createCtx(em) as never,
    )

    const lockCalls = execute.mock.calls.filter((call) => String(call[0]).includes('pg_advisory_xact_lock'))
    const balanceCalls = execute.mock.calls.filter((call) => String(call[0]).includes('quantity_on_hand'))
    expect(lockCalls).toHaveLength(1)
    expect(String(lockCalls[0]?.[0])).toContain('order by lock_key')
    expect(lockCalls[0]?.[1]).toEqual([
      `wms:active-serial:${ORG}:${TENANT}:${VARIANT_ID}:SN-A`,
      `wms:active-serial:${ORG}:${TENANT}:${VARIANT_ID}:SN-B`,
    ])
    expect(balanceCalls).toHaveLength(1)
    expect(String(balanceCalls[0]?.[0])).toContain('for update')
    expect(balanceCalls[0]?.[1]).toEqual([ORG, TENANT, VARIANT_ID, 'SN-A', 'SN-B'])
    expect(execute).toHaveBeenCalledTimes(2)
    expect(applyInventoryReceiveInTransaction).toHaveBeenCalledTimes(2)
  })

  it('receives a fresh serial and ignores historical serials with no on-hand balance', async () => {
    const em = createEm()
    const execute = em.execute
    const receivingLine = line({ expectedQty: '1' })
    stubReceiveLookups(em, receivingLine)

    const handler = commandRegistry.get('wms.asns.receive-line')
    await handler!.execute(
      receiveInput({ receivedQty: 1, targetReceivedQty: 1, serialNumbers: ['SN-NEW'] }),
      createCtx(em) as never,
    )

    expect(applyInventoryReceiveInTransaction).toHaveBeenCalledWith(
      em,
      expect.anything(),
      expect.objectContaining({ serialNumber: 'SN-NEW', quantity: 1 }),
      expect.objectContaining({ catalogVariantId: VARIANT_ID, warehouse: expect.objectContaining({ id: WH_ID }) }),
    )
    const balanceCall = execute.mock.calls.find((call) => String(call[0]).includes('quantity_on_hand'))
    expect(String(balanceCall?.[0])).toContain('quantity_on_hand > 0')
    expect(receivingLine.receivedQty).toBe('1')
  })

  it('does not treat an idempotent replay as a duplicate active serial', async () => {
    const em = createEm()
    const execute = em.execute
    execute.mockImplementation(async (sql: string) => {
      if (String(sql).includes('quantity_on_hand')) return [{ id: 'balance-active' }]
      return []
    })
    const receivingLine = line({
      expectedQty: '1',
      receivedQty: '1',
      serialNumbers: ['SN-X'],
      qcStatus: 'passed',
    })
    findOneWithDecryption.mockImplementation(async (_em, entity, where) => {
      if (entity === Asn) return asn()
      if (entity === ReceivingLine) return receivingLine
      if (entity === Warehouse) return { id: WH_ID, tenantId: TENANT, organizationId: ORG }
      if (entity === WarehouseLocation) {
        return {
          id: (where as { id?: string }).id,
          tenantId: TENANT,
          organizationId: ORG,
          warehouse: { id: WH_ID },
          type: 'staging',
          isActive: true,
        }
      }
      if (entity === PutawayTask) {
        return {
          id: 'open-1',
          quantity: '1',
          status: 'open',
          serialNumber: 'SN-X',
        }
      }
      return null
    })

    const handler = commandRegistry.get('wms.asns.receive-line')
    const result = await handler!.execute(
      receiveInput({ receivedQty: 1, targetReceivedQty: 1, serialNumbers: ['SN-X'] }),
      createCtx(em) as never,
    )

    expect(result).toEqual(expect.objectContaining({ movementIds: [], receivedQty: 1, appliedQty: 0 }))
    expect(applyInventoryReceiveInTransaction).not.toHaveBeenCalled()
    expect(execute.mock.calls.some((call) => String(call[0]).includes('quantity_on_hand'))).toBe(false)
    expect(receivingLine.receivedQty).toBe('1')
  })

  it('reports the written quantity when a QC-failed receipt creates no movements', async () => {
    const em = createEm()
    const receivingLine = line({ expectedQty: '4' })
    stubReceiveLookups(em, receivingLine)

    const handler = commandRegistry.get('wms.asns.receive-line')
    const result = await handler!.execute(
      receiveInput({
        receivedQty: 2,
        targetReceivedQty: 2,
        qcStatus: 'failed',
        rejectionReason: 'damaged',
      }),
      createCtx(em) as never,
    )

    expect(applyInventoryReceiveInTransaction).not.toHaveBeenCalled()
    expect(result).toEqual(expect.objectContaining({
      movementIds: [],
      appliedQty: 2,
      receivedQty: 2,
    }))
    expect(receivingLine.qcStatus).toBe('failed')
    expect(receivingLine.receivedQty).toBe('2')
  })

  it('reports appliedQty 0 when a QC-failed receipt is already at the absolute target', async () => {
    const em = createEm()
    const receivingLine = line({
      expectedQty: '2',
      receivedQty: '2',
      qcStatus: 'failed',
      rejectionReason: 'damaged',
    })
    stubReceiveLookups(em, receivingLine)

    const handler = commandRegistry.get('wms.asns.receive-line')
    const result = await handler!.execute(
      receiveInput({
        receivedQty: 2,
        targetReceivedQty: 2,
        qcStatus: 'failed',
        rejectionReason: 'damaged',
      }),
      createCtx(em) as never,
    )

    expect(result).toEqual(expect.objectContaining({
      movementIds: [],
      appliedQty: 0,
      attemptReplayed: false,
      receivedQty: 2,
    }))
    expect(em.flush).not.toHaveBeenCalled()
    expect(applyInventoryReceiveInTransaction).not.toHaveBeenCalled()
  })

  it.each(['passed', 'failed'] as const)(
    'treats a repeated attempt id as one %s batch when the response was lost',
    async (qcStatus) => {
      const em = createEm()
      const receivingLine = line({
        expectedQty: '8',
        receivedQty: '5',
        qcStatus,
        rejectionReason: qcStatus === 'failed' ? 'damaged' : null,
        appliedReceiveIdempotencyKeys: [ATTEMPT_ID],
      })
      stubReceiveLookups(em, receivingLine)

      const handler = commandRegistry.get('wms.asns.receive-line')
      const result = await handler!.execute(
        receiveInput({
          receivedQty: 3,
          targetReceivedQty: 8,
          qcStatus,
          rejectionReason: qcStatus === 'failed' ? 'damaged' : undefined,
          idempotencyKey: ATTEMPT_ID,
        }),
        createCtx(em, staleLockRequest()) as never,
      )

      expect(result).toEqual(expect.objectContaining({
        movementIds: [],
        appliedQty: 0,
        attemptReplayed: true,
        receivedQty: 5,
      }))
      expect(receivingLine.receivedQty).toBe('5')
      expect(applyInventoryReceiveInTransaction).not.toHaveBeenCalled()
      expect(em.flush).not.toHaveBeenCalled()
    },
  )

  it.each(['passed', 'failed'] as const)(
    'still rejects a new %s batch when the ASN version is stale',
    async (qcStatus) => {
      const em = createEm()
      const receivingLine = line({
        expectedQty: '8',
        receivedQty: '5',
        qcStatus,
        rejectionReason: qcStatus === 'failed' ? 'damaged' : null,
      })
      stubReceiveLookups(em, receivingLine)

      const handler = commandRegistry.get('wms.asns.receive-line')
      await expect(
        handler!.execute(
          receiveInput({
            receivedQty: 3,
            targetReceivedQty: 8,
            qcStatus,
            rejectionReason: qcStatus === 'failed' ? 'damaged' : undefined,
            idempotencyKey: ATTEMPT_ID,
          }),
          createCtx(em, staleLockRequest()) as never,
        ),
      ).rejects.toMatchObject({ status: 409 })

      expect(receivingLine.receivedQty).toBe('5')
      expect(applyInventoryReceiveInTransaction).not.toHaveBeenCalled()
      expect(em.flush).not.toHaveBeenCalled()
    },
  )

  it.each(['passed', 'failed'] as const)(
    'records the attempt id when a %s receipt commits',
    async (qcStatus) => {
      const em = createEm()
      const receivingLine = line({ expectedQty: '5', receivedQty: '2' })
      stubReceiveLookups(em, receivingLine)

      const handler = commandRegistry.get('wms.asns.receive-line')
      const result = await handler!.execute(
        receiveInput({
          receivedQty: 3,
          targetReceivedQty: 5,
          qcStatus,
          rejectionReason: qcStatus === 'failed' ? 'damaged' : undefined,
          idempotencyKey: ATTEMPT_ID,
        }),
        createCtx(em) as never,
      )

      expect(result).toEqual(expect.objectContaining({
        appliedQty: 3,
        attemptReplayed: false,
        receivedQty: 5,
      }))
      expect(receivingLine.appliedReceiveIdempotencyKeys).toEqual([ATTEMPT_ID])
      if (qcStatus === 'passed') {
        expect(applyInventoryReceiveInTransaction).toHaveBeenCalledTimes(1)
      } else {
        expect(applyInventoryReceiveInTransaction).not.toHaveBeenCalled()
      }
    },
  )

  describe('lot number', () => {
    it.each([
      ['passed', '', null, ''],
      ['failed', '', null, null],
      ['passed', '   ', null, ''],
      ['failed', '   ', null, null],
      ['passed', undefined, 'LOT-OLD', 'LOT-OLD'],
      ['failed', undefined, 'LOT-OLD', null],
      ['passed', ' LOT-NEW ', 'LOT-NEW', 'LOT-NEW'],
      ['failed', ' LOT-NEW ', 'LOT-NEW', null],
    ] as const)(
      'stores the line lot number on a %s receipt given lotNumber %j',
      async (qcStatus, lotNumber, expectedLineLotNumber, expectedReceiptLotNumber) => {
        const em = createEm()
        const receivingLine = line({ expectedQty: '5', receivedQty: '2', lotNumber: 'LOT-OLD' })
        stubReceiveLookups(em, receivingLine)

        const handler = commandRegistry.get('wms.asns.receive-line')
        await handler!.execute(
          receiveInput({
            receivedQty: 3,
            targetReceivedQty: 5,
            qcStatus,
            lotNumber,
            rejectionReason: qcStatus === 'failed' ? 'damaged' : undefined,
          }),
          createCtx(em) as never,
        )

        expect(receivingLine.receivedQty).toBe('5')
        expect(receivingLine.lotNumber).toBe(expectedLineLotNumber)
        if (expectedReceiptLotNumber === null) {
          expect(applyInventoryReceiveInTransaction).not.toHaveBeenCalled()
        } else {
          expect(applyInventoryReceiveInTransaction).toHaveBeenCalledWith(
            em,
            expect.anything(),
            expect.objectContaining({ lotNumber: expectedReceiptLotNumber }),
          )
        }
      },
    )
  })
})
