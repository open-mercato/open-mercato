/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import {
  commandRegistry,
  evaluateCommandReplayAuthorization,
  type CommandHandler,
  type CommandRuntimeContext,
  type CommandUndoLogEntry,
  type ReplayRbacService,
} from '@open-mercato/shared/lib/commands'
import {
  SalesCreditMemo,
  SalesInvoice,
  SalesOrder,
  SalesQuote,
} from '../../data/entities'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string, fallback?: string) => fallback ?? key,
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async (em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, where: unknown) => {
    return em.findOne(entity, where)
  }),
  findWithDecryption: jest.fn(async () => []),
}))

import '../documents'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const DOC_ID = '44444444-4444-4444-8444-444444444444'

type DocKindSpec = {
  kind: 'order' | 'quote' | 'invoice' | 'credit_memo'
  updateCommandId: string
  createCommandId: string
  deleteCommandId: string
  manageFeature: string
  entityClass: unknown
  snapshotKey: 'order' | 'quote' | 'invoice' | 'creditMemo'
  numberField: 'orderNumber' | 'quoteNumber' | 'invoiceNumber' | 'creditMemoNumber'
  originalNumber: string
  updatedNumber: string
  customNumber: string
}

const DOC_KINDS: DocKindSpec[] = [
  {
    kind: 'order',
    updateCommandId: 'sales.orders.update',
    createCommandId: 'sales.orders.create',
    deleteCommandId: 'sales.orders.delete',
    manageFeature: 'sales.orders.manage',
    entityClass: SalesOrder,
    snapshotKey: 'order',
    numberField: 'orderNumber',
    originalNumber: 'ORD-1001',
    updatedNumber: 'ORD-2002',
    customNumber: 'ORD-CUSTOM-1',
  },
  {
    kind: 'quote',
    updateCommandId: 'sales.quotes.update',
    createCommandId: 'sales.quotes.create',
    deleteCommandId: 'sales.quotes.delete',
    manageFeature: 'sales.quotes.manage',
    entityClass: SalesQuote,
    snapshotKey: 'quote',
    numberField: 'quoteNumber',
    originalNumber: 'QT-1001',
    updatedNumber: 'QT-2002',
    customNumber: 'QT-CUSTOM-1',
  },
  {
    kind: 'invoice',
    updateCommandId: 'sales.invoices.update',
    createCommandId: 'sales.invoices.create',
    deleteCommandId: 'sales.invoices.delete',
    manageFeature: 'sales.invoices.manage',
    entityClass: SalesInvoice,
    snapshotKey: 'invoice',
    numberField: 'invoiceNumber',
    originalNumber: 'INV-1001',
    updatedNumber: 'INV-2002',
    customNumber: 'INV-CUSTOM-1',
  },
  {
    kind: 'credit_memo',
    updateCommandId: 'sales.credit_memos.update',
    createCommandId: 'sales.credit_memos.create',
    deleteCommandId: 'sales.credit_memos.delete',
    manageFeature: 'sales.credit_memos.manage',
    entityClass: SalesCreditMemo,
    snapshotKey: 'creditMemo',
    numberField: 'creditMemoNumber',
    originalNumber: 'CM-1001',
    updatedNumber: 'CM-2002',
    customNumber: 'CM-CUSTOM-1',
  },
]

function getHandler(id: string): CommandHandler<unknown, unknown> {
  const handler = commandRegistry.get(id)
  if (!handler) throw new Error(`Expected command handler ${id}`)
  return handler
}

function makeRbac(grantedFeatures: readonly string[]): {
  rbac: ReplayRbacService
  userHasAllFeaturesWithEntityManager: jest.Mock
} {
  const granted = new Set(grantedFeatures)
  const userHasAllFeaturesWithEntityManager = jest.fn(
    async (_em: unknown, _userId: string, required: string[]) =>
      required.every((feature) => granted.has(feature)),
  )
  return {
    rbac: {
      userHasAllFeaturesWithEntityManager,
    },
    userHasAllFeaturesWithEntityManager,
  }
}

function makeEm(liveRow: Record<string, unknown> | null, expectedEntityClass: unknown): EntityManager {
  const em = {
    fork: jest.fn(() => em),
    findOne: jest.fn(async (entityClass: unknown, where: Record<string, unknown>) => {
      if (
        entityClass === expectedEntityClass &&
        where.id === DOC_ID &&
        where.tenantId === TENANT_ID &&
        where.organizationId === ORG_ID
      ) {
        return liveRow
      }
      return null
    }),
  }
  return em as unknown as EntityManager
}

function makeCtx(em: EntityManager, rbac: ReplayRbacService): CommandRuntimeContext {
  return {
    container: {
      resolve: jest.fn((name: string) => {
        if (name === 'em') return em
        if (name === 'rbacService') return rbac
        return undefined
      }),
    } as unknown as CommandRuntimeContext['container'],
    auth: {
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_ID,
      email: 'sales@example.com',
      roles: ['employee'],
    },
    organizationScope: {
      tenantId: TENANT_ID,
      selectedId: ORG_ID,
      allowedIds: [ORG_ID],
      filterIds: [ORG_ID],
    },
    selectedOrganizationId: ORG_ID,
    organizationIds: [ORG_ID],
    transactionalEm: em,
  }
}

function makeUpdateLogEntry(
  spec: DocKindSpec,
  beforeNumber: string | null,
  afterNumber: string | null,
  redoInput?: Record<string, unknown>,
): CommandUndoLogEntry {
  const before = beforeNumber !== null
    ? {
        [spec.snapshotKey]: {
          id: DOC_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          [spec.numberField]: beforeNumber,
        },
      }
    : null
  const after = afterNumber !== null
    ? {
        [spec.snapshotKey]: {
          id: DOC_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          [spec.numberField]: afterNumber,
        },
      }
    : null
  return {
    id: 'log-1',
    commandId: spec.updateCommandId,
    resourceId: DOC_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    actorUserId: USER_ID,
    snapshotBefore: before,
    snapshotAfter: after,
    commandPayload: {
      ...(redoInput ? { __redoInput: redoInput } : {}),
      undo: { before, after },
    },
  }
}

describe('sales documents replayAuthorization and sales.documents.number.edit guards', () => {
  it('declares replayAuthorization on all undoable document, line, and adjustment commands', () => {
    const expectedFeatures: Array<[string, string[]]> = [
      ['sales.quotes.create', ['sales.quotes.manage']],
      ['sales.quotes.update', ['sales.quotes.manage']],
      ['sales.quotes.delete', ['sales.quotes.manage']],
      ['sales.quotes.convert_to_order', ['sales.quotes.manage', 'sales.orders.manage']],
      ['sales.orders.create', ['sales.orders.manage']],
      ['sales.orders.update', ['sales.orders.manage']],
      ['sales.orders.delete', ['sales.orders.manage']],
      ['sales.orders.lines.upsert', ['sales.orders.manage']],
      ['sales.orders.lines.delete', ['sales.orders.manage']],
      ['sales.orders.lines.upsert_many', ['sales.orders.manage']],
      ['sales.quotes.lines.upsert', ['sales.quotes.manage']],
      ['sales.quotes.lines.delete', ['sales.quotes.manage']],
      ['sales.orders.adjustments.upsert', ['sales.orders.manage']],
      ['sales.orders.adjustments.delete', ['sales.orders.manage']],
      ['sales.quotes.adjustments.upsert', ['sales.quotes.manage']],
      ['sales.quotes.adjustments.delete', ['sales.quotes.manage']],
      ['sales.invoices.create', ['sales.invoices.manage']],
      ['sales.invoices.update', ['sales.invoices.manage']],
      ['sales.invoices.delete', ['sales.invoices.manage']],
      ['sales.credit_memos.create', ['sales.credit_memos.manage']],
      ['sales.credit_memos.update', ['sales.credit_memos.manage']],
      ['sales.credit_memos.delete', ['sales.credit_memos.manage']],
    ]

    for (const [commandId, features] of expectedFeatures) {
      const handler = getHandler(commandId)
      expect(handler.replayAuthorization).toBeDefined()
      expect((handler.replayAuthorization as { features?: unknown }).features).toEqual(features)
    }
  })

  describe.each(DOC_KINDS)('$kind update number-edit replay enforcement', (spec) => {
    it('denies undo when live and snapshot numbers differ without sales.documents.number.edit', async () => {
      const handler = getHandler(spec.updateCommandId)
      const em = makeEm(
        { id: DOC_ID, tenantId: TENANT_ID, organizationId: ORG_ID, [spec.numberField]: spec.updatedNumber },
        spec.entityClass,
      )
      const { rbac, userHasAllFeaturesWithEntityManager } = makeRbac([spec.manageFeature])
      const ctx = makeCtx(em, rbac)
      const logEntry = makeUpdateLogEntry(spec, spec.originalNumber, spec.updatedNumber)

      await expect(
        handler.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry }),
      ).rejects.toMatchObject({ status: 403 })

      const preview = await evaluateCommandReplayAuthorization({
        handler,
        operation: 'undo',
        logEntry,
        ctx,
        em,
        rbacService: rbac,
        mode: 'preview',
      })
      expect(preview).toMatchObject({ allowed: false, reason: 'can_replay_denied' })
      expect(userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(
        em,
        USER_ID,
        ['sales.documents.number.edit'],
        { tenantId: TENANT_ID, organizationId: ORG_ID },
      )
    })

    it('denies redo when live and snapshot numbers differ without sales.documents.number.edit', async () => {
      const handler = getHandler(spec.updateCommandId)
      const em = makeEm(
        { id: DOC_ID, tenantId: TENANT_ID, organizationId: ORG_ID, [spec.numberField]: spec.originalNumber },
        spec.entityClass,
      )
      const { rbac } = makeRbac([spec.manageFeature])
      const ctx = makeCtx(em, rbac)
      const redoInput = { id: DOC_ID, [spec.numberField]: spec.updatedNumber }
      const logEntry = makeUpdateLogEntry(spec, spec.originalNumber, spec.updatedNumber, redoInput)

      await expect(
        handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx, logEntry }),
      ).rejects.toMatchObject({ status: 403 })

      const preview = await evaluateCommandReplayAuthorization({
        handler,
        operation: 'redo',
        logEntry,
        ctx,
        em,
        rbacService: rbac,
        mode: 'preview',
      })
      expect(preview).toMatchObject({ allowed: false, reason: 'can_replay_denied' })
    })

    it('allows undo and redo when numbers are unchanged without sales.documents.number.edit', async () => {
      const handler = getHandler(spec.updateCommandId)
      const em = makeEm(
        { id: DOC_ID, tenantId: TENANT_ID, organizationId: ORG_ID, [spec.numberField]: spec.originalNumber },
        spec.entityClass,
      )
      const { rbac, userHasAllFeaturesWithEntityManager } = makeRbac([spec.manageFeature])
      const ctx = makeCtx(em, rbac)
      const logEntry = makeUpdateLogEntry(spec, spec.originalNumber, spec.originalNumber, { id: DOC_ID })

      await expect(
        handler.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry }),
      ).resolves.toBeUndefined()
      await expect(
        handler.authorizeReplay!({ operation: 'redo', input: { id: DOC_ID }, ctx, logEntry }),
      ).resolves.toBeUndefined()

      const undoPreview = await evaluateCommandReplayAuthorization({
        handler,
        operation: 'undo',
        logEntry,
        ctx,
        em,
        rbacService: rbac,
        mode: 'preview',
      })
      const redoPreview = await evaluateCommandReplayAuthorization({
        handler,
        operation: 'redo',
        logEntry,
        ctx,
        em,
        rbacService: rbac,
        mode: 'preview',
      })
      expect(undoPreview.allowed).toBe(true)
      expect(redoPreview.allowed).toBe(true)
      expect(userHasAllFeaturesWithEntityManager).not.toHaveBeenCalledWith(
        em,
        USER_ID,
        ['sales.documents.number.edit'],
        expect.anything(),
      )
    })

    it('allows number-changing undo and redo when sales.documents.number.edit is granted', async () => {
      const handler = getHandler(spec.updateCommandId)
      const em = makeEm(
        { id: DOC_ID, tenantId: TENANT_ID, organizationId: ORG_ID, [spec.numberField]: spec.updatedNumber },
        spec.entityClass,
      )
      const { rbac } = makeRbac([spec.manageFeature, 'sales.documents.number.edit'])
      const ctx = makeCtx(em, rbac)
      const logEntry = makeUpdateLogEntry(spec, spec.originalNumber, spec.updatedNumber)

      await expect(
        handler.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry }),
      ).resolves.toBeUndefined()
      await expect(
        handler.authorizeReplay!({ operation: 'redo', input: { id: DOC_ID, [spec.numberField]: spec.updatedNumber }, ctx, logEntry }),
      ).resolves.toBeUndefined()

      const preview = await evaluateCommandReplayAuthorization({
        handler,
        operation: 'undo',
        logEntry,
        ctx,
        em,
        rbacService: rbac,
        mode: 'preview',
      })
      expect(preview.allowed).toBe(true)
    })

    it('fails closed when live document row cannot be resolved on update replay without sales.documents.number.edit', async () => {
      const handler = getHandler(spec.updateCommandId)
      const em = makeEm(null, spec.entityClass)
      const { rbac } = makeRbac([spec.manageFeature])
      const ctx = makeCtx(em, rbac)
      const logEntry = makeUpdateLogEntry(spec, spec.originalNumber, spec.originalNumber)

      await expect(
        handler.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry }),
      ).rejects.toMatchObject({ status: 403 })
    })

    it('denies custom-number create redo without sales.documents.number.edit, allows undo and auto-numbered redo', async () => {
      const handler = getHandler(spec.createCommandId)
      const em = makeEm(null, spec.entityClass)
      const { rbac } = makeRbac([spec.manageFeature])
      const ctx = makeCtx(em, rbac)
      const customLogEntry: CommandUndoLogEntry = {
        id: 'log-create-custom',
        commandId: spec.createCommandId,
        resourceId: DOC_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        actorUserId: USER_ID,
        commandPayload: {
          __redoInput: {
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            [spec.numberField]: spec.customNumber,
          },
          undo: {
            after: {
              [spec.snapshotKey]: {
                id: DOC_ID,
                tenantId: TENANT_ID,
                organizationId: ORG_ID,
                [spec.numberField]: spec.customNumber,
              },
            },
          },
        },
      }

      // Redo denied without number.edit
      await expect(
        handler.authorizeReplay!({
          operation: 'redo',
          input: { tenantId: TENANT_ID, organizationId: ORG_ID, [spec.numberField]: spec.customNumber },
          ctx,
          logEntry: customLogEntry,
        }),
      ).rejects.toMatchObject({ status: 403 })

      const redoPreviewDenied = await evaluateCommandReplayAuthorization({
        handler,
        operation: 'redo',
        logEntry: customLogEntry,
        ctx,
        em,
        rbacService: rbac,
        mode: 'preview',
      })
      expect(redoPreviewDenied).toMatchObject({ allowed: false, reason: 'can_replay_denied' })

      // Undo does NOT require number.edit even for custom-numbered create
      await expect(
        handler.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry: customLogEntry }),
      ).resolves.toBeUndefined()

      const undoPreviewAllowed = await evaluateCommandReplayAuthorization({
        handler,
        operation: 'undo',
        logEntry: customLogEntry,
        ctx,
        em,
        rbacService: rbac,
        mode: 'preview',
      })
      expect(undoPreviewAllowed.allowed).toBe(true)

      // Auto-numbered create redo allowed without number.edit
      const autoLogEntry: CommandUndoLogEntry = {
        ...customLogEntry,
        commandPayload: {
          __redoInput: { tenantId: TENANT_ID, organizationId: ORG_ID },
          undo: {
            after: {
              [spec.snapshotKey]: {
                id: DOC_ID,
                tenantId: TENANT_ID,
                organizationId: ORG_ID,
                [spec.numberField]: spec.originalNumber,
              },
            },
          },
        },
      }
      await expect(
        handler.authorizeReplay!({ operation: 'redo', input: { tenantId: TENANT_ID, organizationId: ORG_ID }, ctx, logEntry: autoLogEntry }),
      ).resolves.toBeUndefined()

      // Custom-number create redo allowed when number.edit IS granted
      const { rbac: privilegedRbac } = makeRbac([spec.manageFeature, 'sales.documents.number.edit'])
      const privilegedCtx = makeCtx(em, privilegedRbac)
      await expect(
        handler.authorizeReplay!({
          operation: 'redo',
          input: { tenantId: TENANT_ID, organizationId: ORG_ID, [spec.numberField]: spec.customNumber },
          ctx: privilegedCtx,
          logEntry: customLogEntry,
        }),
      ).resolves.toBeUndefined()
    })
  })

  it('enforces sales.documents.number.edit on custom-number sales.quotes.convert_to_order redo only', async () => {
    const handler = getHandler('sales.quotes.convert_to_order')
    const em = makeEm(null, SalesOrder)
    const { rbac } = makeRbac(['sales.quotes.manage', 'sales.orders.manage'])
    const ctx = makeCtx(em, rbac)

    const logEntry: CommandUndoLogEntry = {
      id: 'log-convert',
      commandId: 'sales.quotes.convert_to_order',
      resourceId: DOC_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      actorUserId: USER_ID,
      commandPayload: {
        __redoInput: { quoteId: DOC_ID, orderNumber: 'ORD-CUSTOM-CONV' },
        undo: {
          quote: { quote: { id: DOC_ID, tenantId: TENANT_ID, organizationId: ORG_ID, quoteNumber: 'QT-1' } },
          order: { order: { id: DOC_ID, tenantId: TENANT_ID, organizationId: ORG_ID, orderNumber: 'ORD-CUSTOM-CONV' } },
        },
      },
    }

    // Undo allowed without number.edit
    await expect(
      handler.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry }),
    ).resolves.toBeUndefined()

    // Redo denied without number.edit
    await expect(
      handler.authorizeReplay!({ operation: 'redo', input: { quoteId: DOC_ID, orderNumber: 'ORD-CUSTOM-CONV' }, ctx, logEntry }),
    ).rejects.toMatchObject({ status: 403 })

    const redoPreviewDenied = await evaluateCommandReplayAuthorization({
      handler,
      operation: 'redo',
      logEntry,
      ctx,
      em,
      rbacService: rbac,
      mode: 'preview',
    })
    expect(redoPreviewDenied).toMatchObject({ allowed: false, reason: 'can_replay_denied' })

    // Redo allowed when number.edit is granted
    const { rbac: privilegedRbac } = makeRbac([
      'sales.quotes.manage',
      'sales.orders.manage',
      'sales.documents.number.edit',
    ])
    const privilegedCtx = makeCtx(em, privilegedRbac)
    const redoPreviewAllowed = await evaluateCommandReplayAuthorization({
      handler,
      operation: 'redo',
      logEntry,
      ctx: privilegedCtx,
      em,
      rbacService: privilegedRbac,
      mode: 'preview',
    })
    expect(redoPreviewAllowed.allowed).toBe(true)

    // Redo allowed without number.edit when no custom orderNumber was supplied
    const autoConvertLog: CommandUndoLogEntry = {
      ...logEntry,
      commandPayload: {
        __redoInput: { quoteId: DOC_ID },
        undo: {
          quote: { quote: { id: DOC_ID, tenantId: TENANT_ID, organizationId: ORG_ID, quoteNumber: 'QT-1' } },
          order: { order: { id: DOC_ID, tenantId: TENANT_ID, organizationId: ORG_ID, orderNumber: 'ORD-AUTO-1' } },
        },
      },
    }
    const autoPreview = await evaluateCommandReplayAuthorization({
      handler,
      operation: 'redo',
      logEntry: autoConvertLog,
      ctx,
      em,
      rbacService: rbac,
      mode: 'preview',
    })
    expect(autoPreview.allowed).toBe(true)
  })
})
