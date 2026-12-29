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
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  SalesDocumentAddress,
  SalesNote,
  SalesOrder,
  type SalesDocumentKind,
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
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/commands/helpers')
  return {
    ...actual,
    emitCrudSideEffects: jest.fn(async () => undefined),
    emitCrudUndoSideEffects: jest.fn(async () => undefined),
  }
})

import '../notes'
import '../documentAddresses'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const NOTE_ID = '44444444-4444-4444-8444-444444444444'
const ADDRESS_ID = '55555555-5555-4555-8555-555555555555'
const DOC_ID = '66666666-6666-4666-8666-666666666666'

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
    rbac: { userHasAllFeaturesWithEntityManager },
    userHasAllFeaturesWithEntityManager,
  }
}

function makeEm(records: {
  note?: Record<string, unknown> | null
  address?: Record<string, unknown> | null
  order?: Record<string, unknown> | null
}) {
  const em = {
    fork: jest.fn(() => em),
    findOne: jest.fn(async (entityClass: unknown, where: Record<string, unknown>) => {
      if (entityClass === SalesNote && where.id === NOTE_ID) {
        if (where.tenantId === TENANT_ID && where.organizationId === ORG_ID) return records.note ?? null
        return null
      }
      if (entityClass === SalesDocumentAddress && where.id === ADDRESS_ID) {
        if (where.tenantId === TENANT_ID && where.organizationId === ORG_ID) return records.address ?? null
        return null
      }
      if (entityClass === SalesOrder && where.id === DOC_ID) {
        if (where.tenantId === TENANT_ID && where.organizationId === ORG_ID) return records.order ?? null
        return null
      }
      return null
    }),
    remove: jest.fn(),
    flush: jest.fn(async () => undefined),
    create: jest.fn((_cls: unknown, data: Record<string, unknown>) => data),
    persist: jest.fn(),
  }
  return em as unknown as EntityManager & { remove: jest.Mock; flush: jest.Mock }
}

function makeCtx(em: EntityManager, rbac: ReplayRbacService): CommandRuntimeContext {
  return {
    container: {
      resolve: jest.fn((name: string) => {
        if (name === 'em') return em
        if (name === 'rbacService') return rbac
        if (name === 'dataEngine') return {}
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

describe('sales.notes.* replay authorization and scoped undo lookups', () => {
  beforeEach(() => {
    ;(findOneWithDecryption as jest.Mock).mockClear()
  })

  const noteKinds: Array<[SalesDocumentKind, string, string]> = [
    ['order', 'sales.orders.manage', 'sales.quotes.manage'],
    ['quote', 'sales.quotes.manage', 'sales.orders.manage'],
    ['invoice', 'sales.invoices.manage', 'sales.quotes.manage'],
    ['credit_memo', 'sales.credit_memos.manage', 'sales.orders.manage'],
  ]

  it.each(noteKinds)(
    'enforces %s target feature (%s) and denies wrong feature (%s) on undo & redo + canReplay',
    async (contextType, requiredFeature, wrongFeature) => {
      const snapshot = {
        id: NOTE_ID,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        contextType,
        contextId: DOC_ID,
        orderId: contextType === 'order' ? DOC_ID : null,
        quoteId: contextType === 'quote' ? DOC_ID : null,
        body: 'Note body',
        authorUserId: USER_ID,
        appearanceIcon: null,
        appearanceColor: null,
      }

      for (const commandId of ['sales.notes.create', 'sales.notes.update', 'sales.notes.delete'] as const) {
        const handler = getHandler(commandId)
        const em = makeEm({ note: snapshot })
        const logEntry: CommandUndoLogEntry = {
          id: `log-${commandId}`,
          commandId,
          resourceId: NOTE_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          actorUserId: USER_ID,
          commandPayload: {
            undo: commandId === 'sales.notes.create' ? { after: snapshot } : { before: snapshot, after: snapshot },
          },
        }

        const { rbac: wrongRbac } = makeRbac([wrongFeature])
        const wrongCtx = makeCtx(em, wrongRbac)

        await expect(handler.authorizeReplay!({ operation: 'undo', input: {}, ctx: wrongCtx, logEntry })).rejects.toMatchObject({ status: 403 })
        await expect(handler.authorizeReplay!({ operation: 'redo', input: {}, ctx: wrongCtx, logEntry })).rejects.toMatchObject({ status: 403 })

        const deniedPreview = await evaluateCommandReplayAuthorization({
          handler,
          operation: 'undo',
          logEntry,
          ctx: wrongCtx,
          em,
          rbacService: wrongRbac,
          mode: 'preview',
        })
        expect(deniedPreview).toMatchObject({ allowed: false, reason: 'can_replay_denied' })

        const { rbac: rightRbac, userHasAllFeaturesWithEntityManager } = makeRbac([requiredFeature])
        const rightCtx = makeCtx(em, rightRbac)

        await expect(handler.authorizeReplay!({ operation: 'undo', input: {}, ctx: rightCtx, logEntry })).resolves.toBeUndefined()
        await expect(handler.authorizeReplay!({ operation: 'redo', input: {}, ctx: rightCtx, logEntry })).resolves.toBeUndefined()

        const allowedPreview = await evaluateCommandReplayAuthorization({
          handler,
          operation: 'redo',
          logEntry,
          ctx: rightCtx,
          em,
          rbacService: rightRbac,
          mode: 'preview',
        })
        expect(allowedPreview.allowed).toBe(true)
        expect(userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(
          em,
          USER_ID,
          [requiredFeature],
          { tenantId: TENANT_ID, organizationId: ORG_ID },
        )
      }
    },
  )

  it('fails closed when note contextType cannot be resolved', async () => {
    const handler = getHandler('sales.notes.create')
    const em = makeEm({ note: null })
    const { rbac } = makeRbac(['sales.orders.manage', 'sales.quotes.manage'])
    const ctx = makeCtx(em, rbac)
    const logEntry: CommandUndoLogEntry = {
      id: 'log-unresolved',
      commandId: 'sales.notes.create',
      resourceId: NOTE_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      actorUserId: USER_ID,
      commandPayload: {},
    }

    await expect(handler.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry })).rejects.toMatchObject({ status: 403 })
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
  })

  it('scopes sales.notes.create.undo and update.undo lookups by tenantId and organizationId', async () => {
    const noteRow = {
      id: NOTE_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      contextType: 'order' as const,
      contextId: DOC_ID,
      orderId: DOC_ID,
      quoteId: null,
      body: 'Hello',
      authorUserId: USER_ID,
      appearanceIcon: null,
      appearanceColor: null,
    }
    const em = makeEm({ note: noteRow, order: { id: DOC_ID, tenantId: TENANT_ID, organizationId: ORG_ID } })
    const { rbac } = makeRbac(['sales.orders.manage'])
    const ctx = makeCtx(em, rbac)

    const createHandler = getHandler('sales.notes.create')
    await createHandler.undo!({
      input: {},
      ctx,
      logEntry: {
        resourceId: NOTE_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        commandPayload: { undo: { after: noteRow } },
      },
    })
    expect(findOneWithDecryption).toHaveBeenCalledWith(
      em,
      SalesNote,
      { id: NOTE_ID, tenantId: TENANT_ID, organizationId: ORG_ID },
      {},
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(em.remove).toHaveBeenCalledWith(noteRow)

    ;(findOneWithDecryption as jest.Mock).mockClear()
    const updateHandler = getHandler('sales.notes.update')
    await updateHandler.undo!({
      input: {},
      ctx,
      logEntry: {
        resourceId: NOTE_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        commandPayload: { undo: { before: noteRow } },
      },
    })
    expect(findOneWithDecryption).toHaveBeenCalledWith(
      em,
      SalesOrder,
      { id: DOC_ID, tenantId: TENANT_ID, organizationId: ORG_ID },
      {},
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(findOneWithDecryption).toHaveBeenCalledWith(
      em,
      SalesNote,
      { id: NOTE_ID, tenantId: TENANT_ID, organizationId: ORG_ID },
      {},
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
  })
})

describe('sales.document-addresses.* replay authorization', () => {
  const addressKinds: Array<['order' | 'quote', string, string]> = [
    ['order', 'sales.orders.manage', 'sales.quotes.manage'],
    ['quote', 'sales.quotes.manage', 'sales.orders.manage'],
  ]

  it.each(addressKinds)(
    'enforces %s documentKind feature (%s) and denies %s on undo & redo + canReplay',
    async (documentKind, requiredFeature, wrongFeature) => {
      const snapshot = {
        id: ADDRESS_ID,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        documentId: DOC_ID,
        documentKind,
        customerAddressId: null,
        name: null,
        purpose: 'shipping',
        companyName: null,
        addressLine1: 'Main St 1',
        addressLine2: null,
        buildingNumber: null,
        flatNumber: null,
        city: 'Warsaw',
        region: null,
        postalCode: '00-001',
        country: 'PL',
        latitude: null,
        longitude: null,
      }

      for (const commandId of [
        'sales.document-addresses.create',
        'sales.document-addresses.update',
        'sales.document-addresses.delete',
      ] as const) {
        const handler = getHandler(commandId)
        const em = makeEm({ address: snapshot })
        const logEntry: CommandUndoLogEntry = {
          id: `log-${commandId}`,
          commandId,
          resourceId: ADDRESS_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          actorUserId: USER_ID,
          commandPayload: {
            undo: commandId === 'sales.document-addresses.create'
              ? { after: snapshot }
              : { before: snapshot, after: snapshot },
          },
        }

        const { rbac: wrongRbac } = makeRbac([wrongFeature])
        const wrongCtx = makeCtx(em, wrongRbac)

        await expect(handler.authorizeReplay!({ operation: 'undo', input: {}, ctx: wrongCtx, logEntry })).rejects.toMatchObject({ status: 403 })
        await expect(handler.authorizeReplay!({ operation: 'redo', input: {}, ctx: wrongCtx, logEntry })).rejects.toMatchObject({ status: 403 })

        const deniedPreview = await evaluateCommandReplayAuthorization({
          handler,
          operation: 'redo',
          logEntry,
          ctx: wrongCtx,
          em,
          rbacService: wrongRbac,
          mode: 'preview',
        })
        expect(deniedPreview).toMatchObject({ allowed: false, reason: 'can_replay_denied' })

        const { rbac: rightRbac } = makeRbac([requiredFeature])
        const rightCtx = makeCtx(em, rightRbac)

        await expect(handler.authorizeReplay!({ operation: 'undo', input: {}, ctx: rightCtx, logEntry })).resolves.toBeUndefined()
        await expect(handler.authorizeReplay!({ operation: 'redo', input: {}, ctx: rightCtx, logEntry })).resolves.toBeUndefined()

        const allowedPreview = await evaluateCommandReplayAuthorization({
          handler,
          operation: 'undo',
          logEntry,
          ctx: rightCtx,
          em,
          rbacService: rightRbac,
          mode: 'preview',
        })
        expect(allowedPreview.allowed).toBe(true)
      }
    },
  )

  it('requires both sales.orders.manage and sales.quotes.manage when update spans order and quote kinds', async () => {
    const handler = getHandler('sales.document-addresses.update')
    const before = { id: ADDRESS_ID, organizationId: ORG_ID, tenantId: TENANT_ID, documentId: DOC_ID, documentKind: 'order' }
    const after = { id: ADDRESS_ID, organizationId: ORG_ID, tenantId: TENANT_ID, documentId: DOC_ID, documentKind: 'quote' }
    const em = makeEm({ address: after })
    const logEntry: CommandUndoLogEntry = {
      id: 'log-cross-kind',
      commandId: 'sales.document-addresses.update',
      resourceId: ADDRESS_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      actorUserId: USER_ID,
      commandPayload: { undo: { before, after } },
    }

    const { rbac: onlyOrders } = makeRbac(['sales.orders.manage'])
    await expect(
      handler.authorizeReplay!({ operation: 'undo', input: {}, ctx: makeCtx(em, onlyOrders), logEntry }),
    ).rejects.toMatchObject({ status: 403 })

    const { rbac: both } = makeRbac(['sales.orders.manage', 'sales.quotes.manage'])
    await expect(
      handler.authorizeReplay!({ operation: 'undo', input: {}, ctx: makeCtx(em, both), logEntry }),
    ).resolves.toBeUndefined()
  })

  it('fails closed when documentKind is unresolved', async () => {
    const handler = getHandler('sales.document-addresses.delete')
    const em = makeEm({ address: null })
    const { rbac } = makeRbac(['sales.orders.manage', 'sales.quotes.manage'])
    const ctx = makeCtx(em, rbac)
    const logEntry: CommandUndoLogEntry = {
      id: 'log-addr-unresolved',
      commandId: 'sales.document-addresses.delete',
      resourceId: ADDRESS_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      actorUserId: USER_ID,
      commandPayload: {},
    }

    await expect(handler.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry })).rejects.toMatchObject({ status: 403 })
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
  })
})
