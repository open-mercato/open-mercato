/** @jest-environment node */

/**
 * Regression tests for #14993: editing `externalReference` or `customerReference`
 * on a sales order or sales quote must be captured in graph snapshots, recorded
 * in action logs / version history with explicit `changes`, and restored cleanly
 * by undo / redo (including delete-undo and backward-compatible historical logs).
 */

import { asValue, createContainer, InjectionMode } from 'awilix'
import { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { SalesOrder, SalesQuote } from '../../data/entities'
import '../documents'
import { createSalesDocumentLockKyselyFixture } from './salesDocumentLockFixture'

jest.mock('@open-mercato/shared/lib/encryption/toggles', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/encryption/toggles'),
  isTenantDataEncryptionEnabled: () => false,
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string, fallback?: string) => fallback ?? key,
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

jest.mock('@open-mercato/shared/lib/crud/cache', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/crud/cache')
  return {
    ...actual,
    invalidateCrudCache: jest.fn(),
  }
})

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: jest.fn(async () => ({})),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async () => null),
  findWithDecryption: jest.fn(async () => []),
}))

const ORDER_ID = '11111111-1111-4111-8111-111111111111'
const QUOTE_ID = '44444444-4444-4444-8444-444444444444'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const TENANT_ID = '33333333-3333-4333-8333-333333333333'

type DocKind = 'order' | 'quote'

function makeDocument(kind: DocKind, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base = {
    id: kind === 'order' ? ORDER_ID : QUOTE_ID,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    externalReference: null as string | null,
    customerReference: null as string | null,
    statusEntryId: null,
    status: null,
    customerEntityId: null,
    customerContactId: null,
    customerSnapshot: null,
    billingAddressId: null,
    shippingAddressId: null,
    billingAddressSnapshot: null,
    shippingAddressSnapshot: null,
    currencyCode: 'USD',
    comments: null as string | null,
    taxInfo: null,
    shippingMethodId: null,
    shippingMethodCode: null,
    deliveryWindowId: null,
    deliveryWindowCode: null,
    paymentMethodId: null,
    paymentMethodCode: null,
    channelId: null,
    shippingMethodSnapshot: null,
    deliveryWindowSnapshot: null,
    paymentMethodSnapshot: null,
    metadata: null,
    customFieldSetId: null,
    subtotalNetAmount: '0',
    subtotalGrossAmount: '0',
    discountTotalAmount: '0',
    taxTotalAmount: '0',
    grandTotalNetAmount: '0',
    grandTotalGrossAmount: '0',
    totalsSnapshot: null,
    lineItemCount: 0,
    updatedAt: new Date('2026-12-30T10:00:00.000Z'),
    deletedAt: null,
  }
  if (kind === 'order') {
    return {
      ...base,
      orderNumber: 'ORD-14993',
      fulfillmentStatusEntryId: null,
      fulfillmentStatus: null,
      paymentStatusEntryId: null,
      paymentStatus: null,
      exchangeRate: null,
      taxStrategyKey: null,
      discountStrategyKey: null,
      placedAt: null,
      expectedDeliveryAt: null,
      dueAt: null,
      internalNotes: null,
      shippingNetAmount: '0',
      shippingGrossAmount: '0',
      surchargeTotalAmount: '0',
      paidTotalAmount: '0',
      refundedTotalAmount: '0',
      outstandingAmount: '0',
      totalsMode: 'computed',
      cancellationTransitionId: null,
      staffNotificationDeferred: false,
      ...overrides,
    }
  }
  return {
    ...base,
    quoteNumber: 'QUO-14993',
    validFrom: null,
    validUntil: null,
    approvalRequirement: null,
    ...overrides,
  }
}

function createHarness(kind: DocKind, initialOverrides: Record<string, unknown> = {}) {
  const entityClass = kind === 'order' ? SalesOrder : SalesQuote
  const docId = kind === 'order' ? ORDER_ID : QUOTE_ID
  let storedDoc: Record<string, unknown> | null = makeDocument(kind, initialOverrides)
  const createdEntities: Array<{ entity: unknown; data: Record<string, unknown> }> = []

  jest.mocked(findOneWithDecryption).mockImplementation(async (_em, requested) => {
    if (requested === entityClass) return storedDoc as never
    return null as never
  })
  jest.mocked(findWithDecryption).mockImplementation(async () => [] as never)

  const em: Record<string, unknown> = {
    fork: () => em,
    transactional: async (cb: (tx: unknown) => Promise<unknown>) => cb(em),
    findOne: jest.fn(async (requested: unknown) => (requested === entityClass ? storedDoc : null)),
    find: jest.fn(async () => []),
    count: jest.fn(async () => 0),
    create: jest.fn((entity: unknown, data: Record<string, unknown>) => {
      const instance = { ...data }
      createdEntities.push({ entity, data: instance })
      if (entity === entityClass) storedDoc = instance
      return instance
    }),
    persist: jest.fn(),
    remove: jest.fn(),
    nativeDelete: jest.fn(async () => 0),
    flush: jest.fn(async () => {}),
    clear: jest.fn(),
    begin: jest.fn(async () => {}),
    commit: jest.fn(async () => {}),
    rollback: jest.fn(async () => {}),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
    getKysely: () => createSalesDocumentLockKyselyFixture(docId),
    getUnitOfWork: () => ({ unsetIdentity: jest.fn() }),
  }

  const loggedEntries: Array<Record<string, unknown>> = []
  const actionLogService = {
    log: jest.fn(async (payload: Record<string, unknown>) => {
      const entry = {
        id: `log-${loggedEntries.length + 1}`,
        undoToken: `undo-${loggedEntries.length + 1}`,
        ...payload,
      }
      loggedEntries.push(entry)
      return entry
    }),
  }
  const dataEngine = {
    markOrmEntityChange: jest.fn(),
    flushOrmEntityChanges: jest.fn(async () => {}),
  }

  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  container.register({
    em: asValue(em),
    actionLogService: asValue(actionLogService),
    dataEngine: asValue(dataEngine),
  })

  const ctx: CommandRuntimeContext = {
    container,
    auth: { tenantId: TENANT_ID, orgId: ORG_ID, sub: 'user-1', roles: [] },
    selectedOrganizationId: ORG_ID,
    organizationScope: null,
    organizationIds: null,
  }

  const bus = new CommandBus()
  const commandId = kind === 'order' ? 'sales.orders.update' : 'sales.quotes.update'

  return {
    bus,
    ctx,
    em,
    commandId,
    docId,
    loggedEntries,
    actionLogService,
    createdEntities,
    getDoc: () => storedDoc,
    setDoc: (next: Record<string, unknown> | null) => {
      storedDoc = next
    },
  }
}

describe.each(['order', 'quote'] as const)(
  'sales.%ss.update — externalReference & customerReference audit, undo, redo (#14993)',
  (kind) => {
    afterEach(() => {
      jest.clearAllMocks()
    })

    it.each([
      ['externalReference', 'EXT-100', 'EXT-200'],
      ['customerReference', 'PO-100', 'PO-200'],
    ] as const)(
      'records audit changes, snapshots, and undo/redo lifecycle when editing %s',
      async (field, firstValue, secondValue) => {
        const harness = createHarness(kind)
        const handler = commandRegistry.get(harness.commandId)!

        // 1. Set initial value from null -> firstValue
        const setRes = await harness.bus.execute(harness.commandId, {
          input: { id: harness.docId, [field]: `  ${firstValue}  ` },
          ctx: harness.ctx,
        })
        expect(harness.getDoc()?.[field]).toBe(firstValue)
        expect(setRes.logEntry).toBeTruthy()
        expect(harness.loggedEntries).toHaveLength(1)

        const firstLog = harness.loggedEntries[0]
        expect(firstLog.changes).toEqual({
          [field]: { from: null, to: firstValue },
        })
        expect((firstLog.snapshotBefore as Record<string, Record<string, unknown>>)?.[kind]?.[field]).toBeNull()
        expect((firstLog.snapshotAfter as Record<string, Record<string, unknown>>)?.[kind]?.[field]).toBe(firstValue)

        // 2. Update firstValue -> secondValue
        const updateRes = await harness.bus.execute(harness.commandId, {
          input: { id: harness.docId, [field]: secondValue },
          ctx: harness.ctx,
        })
        expect(harness.getDoc()?.[field]).toBe(secondValue)
        expect(updateRes.logEntry).toBeTruthy()
        expect(harness.loggedEntries).toHaveLength(2)

        const secondLog = harness.loggedEntries[1]
        expect(secondLog.changes).toEqual({
          [field]: { from: firstValue, to: secondValue },
        })

        // 3. Undo second update -> restores firstValue
        await handler.undo?.({
          logEntry: {
            commandPayload: {
              undo: {
                before: secondLog.snapshotBefore,
                after: secondLog.snapshotAfter,
              },
            },
          },
          ctx: harness.ctx,
          input: {},
        } as never)
        expect(harness.getDoc()?.[field]).toBe(firstValue)

        // 4. Redo second update -> re-applies secondValue
        await handler.redo?.({
          input: { id: harness.docId, [field]: secondValue },
          ctx: harness.ctx,
          logEntry: secondLog,
        } as never)
        expect(harness.getDoc()?.[field]).toBe(secondValue)

        // 5. Clear value to null via whitespace-only string -> logs change and undo restores secondValue
        await harness.bus.execute(harness.commandId, {
          input: { id: harness.docId, [field]: '   ' },
          ctx: harness.ctx,
        })
        expect(harness.getDoc()?.[field]).toBeNull()
        expect(harness.loggedEntries).toHaveLength(3)
        const clearLog = harness.loggedEntries[2]
        expect(clearLog.changes).toEqual({
          [field]: { from: secondValue, to: null },
        })

        await handler.undo?.({
          logEntry: {
            commandPayload: {
              undo: {
                before: clearLog.snapshotBefore,
                after: clearLog.snapshotAfter,
              },
            },
          },
          ctx: harness.ctx,
          input: {},
        } as never)
        expect(harness.getDoc()?.[field]).toBe(secondValue)
      },
    )

    it('records both externalReference and customerReference when edited together', async () => {
      const harness = createHarness(kind)

      await harness.bus.execute(harness.commandId, {
        input: {
          id: harness.docId,
          externalReference: 'EXT-BOTH',
          customerReference: 'CUST-BOTH',
        },
        ctx: harness.ctx,
      })

      expect(harness.loggedEntries).toHaveLength(1)
      expect(harness.loggedEntries[0].changes).toEqual({
        externalReference: { from: null, to: 'EXT-BOTH' },
        customerReference: { from: null, to: 'CUST-BOTH' },
      })
    })

    it('skips creating an audit log when externalReference and customerReference are unchanged', async () => {
      const harness = createHarness(kind, {
        externalReference: 'EXT-SAME',
        customerReference: 'CUST-SAME',
      })

      const res = await harness.bus.execute(harness.commandId, {
        input: {
          id: harness.docId,
          externalReference: '  EXT-SAME  ',
          customerReference: 'CUST-SAME',
        },
        ctx: harness.ctx,
      })

      expect(res.logEntry).toBeNull()
      expect(harness.actionLogService.log).not.toHaveBeenCalled()
    })

    it('rejects stale undo with 409 when externalReference was changed afterwards', async () => {
      const harness = createHarness(kind, { externalReference: 'EXT-V1' })
      const handler = commandRegistry.get(harness.commandId)!

      await harness.bus.execute(harness.commandId, {
        input: { id: harness.docId, externalReference: 'EXT-V2' },
        ctx: harness.ctx,
      })
      const firstEditLog = harness.loggedEntries[0]

      await harness.bus.execute(harness.commandId, {
        input: { id: harness.docId, externalReference: 'EXT-V3' },
        ctx: harness.ctx,
      })
      expect(harness.getDoc()?.externalReference).toBe('EXT-V3')

      await expect(
        handler.undo?.({
          logEntry: {
            commandPayload: {
              undo: {
                before: firstEditLog.snapshotBefore,
                after: firstEditLog.snapshotAfter,
              },
            },
          },
          ctx: harness.ctx,
          input: {},
        } as never),
      ).rejects.toMatchObject({ status: 409 })
      expect(harness.getDoc()?.externalReference).toBe('EXT-V3')
    })

    it('preserves existing references when undoing a historical snapshot that omitted them', async () => {
      const harness = createHarness(kind, {
        externalReference: 'EXT-KEEP',
        customerReference: 'CUST-KEEP',
        comments: 'Updated note',
      })
      const handler = commandRegistry.get(harness.commandId)!

      const beforeHeader = makeDocument(kind, { comments: 'Original note' })
      const afterHeader = makeDocument(kind, { comments: 'Updated note' })
      delete beforeHeader.externalReference
      delete beforeHeader.customerReference
      delete afterHeader.externalReference
      delete afterHeader.customerReference

      const makeGraph = (header: Record<string, unknown>) => ({
        [kind]: {
          ...header,
          updatedAt: undefined,
        },
        lines: [],
        adjustments: [],
        addresses: [],
        notes: [],
        tags: [],
        ...(kind === 'order' ? { shipments: [], payments: [] } : {}),
      })

      await handler.undo?.({
        logEntry: {
          commandPayload: {
            undo: {
              before: makeGraph(beforeHeader),
              after: makeGraph(afterHeader),
            },
          },
        },
        ctx: harness.ctx,
        input: {},
      } as never)

      expect(harness.getDoc()?.comments).toBe('Original note')
      expect(harness.getDoc()?.externalReference).toBe('EXT-KEEP')
      expect(harness.getDoc()?.customerReference).toBe('CUST-KEEP')
    })

    it('restores externalReference and customerReference when re-creating a deleted document on undo', async () => {
      const harness = createHarness(kind, {
        externalReference: 'EXT-RESTORE',
        customerReference: 'CUST-RESTORE',
      })
      const handler = commandRegistry.get(harness.commandId)!

      // Capture snapshot before "deletion"
      const prepared = await handler.prepare?.({ id: harness.docId, externalReference: 'EXT-RESTORE' } as never, harness.ctx)
      const beforeSnapshot = (prepared as { before?: unknown })?.before
      expect(beforeSnapshot).toBeTruthy()

      // Simulate deleted entity (findOneWithDecryption returns null)
      harness.setDoc(null)

      await handler.undo?.({
        logEntry: {
          commandPayload: {
            undo: { before: beforeSnapshot },
          },
        },
        ctx: harness.ctx,
        input: {},
      } as never)

      expect(harness.getDoc()).toMatchObject({
        id: harness.docId,
        externalReference: 'EXT-RESTORE',
        customerReference: 'CUST-RESTORE',
      })
    })
  },
)
