import { LockMode } from '@mikro-orm/core'
import type { CommandHandler, CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import type { ProductUpdateInput } from '../../data/validators'

const registerCommand = jest.fn()
const findWithDecryption = jest.fn()
const findOneWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand,
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

type OfferRow = {
  id: string
  channelId: string
  title: string
  description: string | null
  defaultMediaId: string | null
  defaultMediaUrl: string | null
  metadata: Record<string, unknown> | null
  isActive: boolean
}

type ProductUpdateResult = { productId: string; updatedAt: string }
type ProductUpdateHandler = CommandHandler<ProductUpdateInput, ProductUpdateResult> & {
  undo: (opts: { logEntry: unknown; ctx: unknown }) => Promise<void>
}

const productId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const tenantId = '33333333-3333-4333-8333-333333333333'

function offer(id: string, channelId: string, overrides: Partial<OfferRow> = {}): OfferRow {
  return {
    id,
    channelId,
    title: `Offer ${id}`,
    description: null,
    defaultMediaId: null,
    defaultMediaUrl: null,
    metadata: null,
    isActive: true,
    ...overrides,
  }
}

function productSnapshot(offers: OfferRow[], title = 'Old title') {
  return {
    id: productId,
    organizationId,
    tenantId,
    title,
    subtitle: null,
    description: null,
    sku: null,
    handle: null,
    taxRateId: null,
    taxRate: null,
    productType: 'simple',
    statusEntryId: null,
    primaryCurrencyCode: null,
    defaultUnit: null,
    defaultSalesUnit: null,
    defaultSalesUnitQuantity: '1',
    weightValue: null,
    weightUnit: null,
    dimensions: null,
    metadata: null,
    customFieldsetCode: null,
    optionSchemaId: null,
    isConfigurable: false,
    isActive: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    offers: offers.map((entry) => ({ ...entry, metadata: entry.metadata ? { ...entry.metadata } : null })),
    categoryIds: [],
    tags: [],
    custom: {},
  }
}

function loadUpdateCommand(): ProductUpdateHandler {
  let command: ProductUpdateHandler | undefined
  jest.isolateModules(() => {
    require('../products')
    command = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'catalog.products.update')?.[0]
  })
  if (!command) throw new Error('catalog.products.update not registered')
  return command
}

function createHarness(current: OfferRow[], elsewhere: OfferRow[] = [], pricedOffers: OfferRow[] = []) {
  const rows: OfferRow[] = current.map((entry) => ({ ...entry }))
  const removed: OfferRow[] = []
  const created: OfferRow[] = []
  const events: string[] = []
  const record = { ...productSnapshot([]), optionSchemaTemplate: null, createdAt: new Date(), updatedAt: new Date() }
  const em = {
    findOne: jest.fn().mockResolvedValue(record),
    find: jest.fn().mockImplementation(async (entity: unknown) => {
      const name = typeof entity === 'function' ? (entity as { name: string }).name : String(entity)
      if (name === 'CatalogOffer') return rows.slice()
      return []
    }),
    count: jest.fn().mockResolvedValue(0),
    create: jest.fn().mockImplementation((entity: unknown, payload: Record<string, unknown>) => {
      const name = typeof entity === 'function' ? (entity as { name: string }).name : String(entity)
      if (name !== 'CatalogOffer') return payload
      const row = offer(String(payload.id), String(payload.channelId))
      created.push(row)
      events.push(`create:${row.id}`)
      return row
    }),
    remove: jest.fn().mockImplementation((entity: OfferRow) => {
      removed.push(entity)
      events.push(`remove:${entity.id}`)
    }),
    persist: jest.fn(),
    flush: jest.fn().mockImplementation(async () => {
      events.push(`flush:${rows.map((row) => `${row.id}@${row.channelId}`).join(',')}`)
    }),
    begin: jest.fn().mockResolvedValue(undefined),
    commit: jest.fn().mockResolvedValue(undefined),
    rollback: jest.fn().mockResolvedValue(undefined),
    getReference: jest.fn(),
    fork: jest.fn(),
  }
  em.fork.mockReturnValue(em)
  const ctx = {
    container: {
      resolve: jest.fn((token: string) => {
        if (token === 'em') return em
        if (token === 'dataEngine') return { markOrmEntityChange: jest.fn() }
        return undefined
      }),
    },
    auth: { sub: 'user-1', tenantId, orgId: organizationId },
    organizationScope: null,
    selectedOrganizationId: null,
    organizationIds: null,
  }
  findOneWithDecryption.mockResolvedValue(record)
  findWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: { id?: { $in?: string[] }; offer?: { $in?: string[] } }) => {
    const name = typeof entity === 'function' ? (entity as { name: string }).name : String(entity)
    if (name === 'CatalogProductPrice') {
      return pricedOffers.filter((row) => where.offer?.$in?.includes(row.id)).map((row) => ({ offer: row }))
    }
    if (name !== 'CatalogOffer') return []
    const ids = where?.id?.$in ?? []
    return [...rows, ...elsewhere].filter((row) => ids.includes(row.id))
  })
  const byId = (id: string) => rows.find((row) => row.id === id)
  return { ctx, em, removed, created, byId, events }
}

async function undoUpdate(
  beforeOffers: OfferRow[],
  afterOffers: OfferRow[],
  current: OfferRow[],
  elsewhere: OfferRow[] = [],
) {
  const harness = createHarness(current, elsewhere)
  const logEntry = {
    payload: {
      undo: {
        before: productSnapshot(beforeOffers),
        after: productSnapshot(afterOffers, 'New title'),
      },
    },
  }
  await loadUpdateCommand().undo({ logEntry, ctx: harness.ctx })
  return harness
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.resetModules()
})

describe('catalog.products.update undo — offers', () => {
  it('reads the product offers under a row lock before comparing them', async () => {
    const offerA = offer('offer-a', 'web')
    const { em } = await undoUpdate([], [offerA], [offerA])
    const offerRead = em.find.mock.calls.find(
      ([entity]: [unknown]) => (entity as { name?: string }).name === 'CatalogOffer',
    )
    expect(offerRead?.[2]).toEqual(
      expect.objectContaining({ lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }),
    )
  })

  it('keeps an offer that was added after the update', async () => {
    const offerA = offer('offer-a', 'web')
    const later = offer('offer-b', 'retail')
    const { removed } = await undoUpdate([offerA], [offerA], [offerA, later])
    expect(removed.map((row) => row.id)).toEqual([])
  })

  it('keeps a later edit to an offer the update did not change', async () => {
    const offerA = offer('offer-a', 'web', { title: 'Original' })
    const { byId, removed } = await undoUpdate([offerA], [offerA], [{ ...offerA, title: 'Edited later' }])
    expect(byId('offer-a')?.title).toBe('Edited later')
    expect(removed).toHaveLength(0)
  })

  it('does not resurrect an offer that was deleted after the update', async () => {
    const offerA = offer('offer-a', 'web')
    const { created } = await undoUpdate([offerA], [offerA], [])
    expect(created).toHaveLength(0)
  })

  it('removes an offer the update created when it is unchanged since', async () => {
    const added = offer('offer-c', 'retail')
    const { removed } = await undoUpdate([], [added], [added])
    expect(Array.from(new Set(removed.map((row) => row.id)))).toEqual(['offer-c'])
  })

  it('keeps an offer the update created when it was edited afterwards', async () => {
    const added = offer('offer-c', 'retail')
    const { removed } = await undoUpdate([], [added], [{ ...added, title: 'Edited later' }])
    expect(removed).toHaveLength(0)
  })

  it('reverts an offer the update edited when it is unchanged since', async () => {
    const beforeOffer = offer('offer-a', 'web', { title: 'Before', metadata: { a: 1, b: 2 } })
    const afterOffer = { ...beforeOffer, title: 'After', metadata: { a: 1, b: 3 } }
    const { byId } = await undoUpdate([beforeOffer], [afterOffer], [{ ...afterOffer, metadata: { b: 3, a: 1 } }])
    expect(byId('offer-a')?.title).toBe('Before')
    expect(byId('offer-a')?.metadata).toEqual({ a: 1, b: 2 })
  })

  it('keeps a later edit to an offer the update edited', async () => {
    const beforeOffer = offer('offer-a', 'web', { title: 'Before' })
    const afterOffer = { ...beforeOffer, title: 'After' }
    const { byId } = await undoUpdate([beforeOffer], [afterOffer], [{ ...afterOffer, title: 'Edited later' }])
    expect(byId('offer-a')?.title).toBe('Edited later')
  })

  it('recreates an offer the update removed', async () => {
    const removedByUpdate = offer('offer-a', 'web', { title: 'Restore me' })
    const { created } = await undoUpdate([removedByUpdate], [], [])
    expect(created.map((row) => [row.id, row.channelId, row.title])).toEqual([['offer-a', 'web', 'Restore me']])
  })

  it('keeps an offer the update removed when an offer undo already recreated it', async () => {
    const removedByUpdate = offer('offer-a', 'web', { title: 'Edited' })
    const recreated = { ...removedByUpdate, title: 'Original' }
    const { byId, created, removed } = await undoUpdate([removedByUpdate], [], [recreated])
    expect(byId('offer-a')?.title).toBe('Original')
    expect(created).toHaveLength(0)
    expect(removed).toHaveLength(0)
  })

  it('keeps an offer the update removed when an offer undo restored it under another product', async () => {
    const removedByUpdate = offer('offer-a', 'web')
    const restoredElsewhere = { ...removedByUpdate, title: 'Back on the other product' }
    const { created, removed } = await undoUpdate([removedByUpdate], [], [], [restoredElsewhere])
    expect(created).toHaveLength(0)
    expect(removed).toHaveLength(0)
    const offerLookup = findWithDecryption.mock.calls.find(([, entity]) => (entity as { name: string }).name === 'CatalogOffer')
    expect(offerLookup?.[2]).toEqual({ tenantId, organizationId, id: { $in: ['offer-a'] } })
    expect(offerLookup?.[4]).toEqual({ tenantId, organizationId })
  })

  it('keeps a newer offer that took the channel of an offer the update removed', async () => {
    const removedByUpdate = offer('offer-a', 'web')
    const newer = offer('offer-d', 'web')
    const { created, removed } = await undoUpdate([removedByUpdate], [], [newer])
    expect(removed).toHaveLength(0)
    expect(created).toHaveLength(0)
  })

  it('flushes the removal before moving an offer back onto the freed channel', async () => {
    const beforeA = offer('offer-a', 'web')
    const afterA = { ...beforeA, channelId: 'retail' }
    const addedOnWeb = offer('offer-c', 'web')
    const { byId, events } = await undoUpdate([beforeA], [afterA, addedOnWeb], [afterA, addedOnWeb])
    expect(byId('offer-a')?.channelId).toBe('web')
    const removeIndex = events.indexOf('remove:offer-c')
    expect(removeIndex).toBeGreaterThanOrEqual(0)
    expect(events[removeIndex + 1]?.startsWith('flush:')).toBe(true)
  })

  it('moves an offer off a channel before recreating the removed offer that owned it', async () => {
    const beforeA = offer('offer-a', 'web')
    const beforeB = offer('offer-b', 'retail')
    const afterA = { ...beforeA, channelId: 'retail' }
    const { byId, created, events } = await undoUpdate([beforeA, beforeB], [afterA], [afterA])
    expect(byId('offer-a')?.channelId).toBe('web')
    expect(created.map((row) => [row.id, row.channelId])).toEqual([['offer-b', 'retail']])
    const createIndex = events.indexOf('create:offer-b')
    expect(events.slice(0, createIndex)).toContain('flush:offer-a@web')
  })

  it('restores chained channel moves in dependency order', async () => {
    const beforeB = offer('offer-b', 'ch-x')
    const beforeA = offer('offer-a', 'ch-y')
    const afterB = { ...beforeB, channelId: 'ch-z' }
    const afterA = { ...beforeA, channelId: 'ch-x' }
    const { byId, events } = await undoUpdate([beforeB, beforeA], [afterB, afterA], [afterB, afterA])
    expect(byId('offer-a')?.channelId).toBe('ch-y')
    expect(byId('offer-b')?.channelId).toBe('ch-x')
    expect(events).toContain('flush:offer-b@ch-z,offer-a@ch-y')
  })

  it('leaves offers whose channels the update swapped', async () => {
    const beforeA = offer('offer-a', 'web')
    const beforeB = offer('offer-b', 'retail')
    const afterA = { ...beforeA, channelId: 'retail' }
    const afterB = { ...beforeB, channelId: 'web' }
    const { byId, removed, created } = await undoUpdate([beforeA, beforeB], [afterA, afterB], [afterA, afterB])
    expect(byId('offer-a')?.channelId).toBe('retail')
    expect(byId('offer-b')?.channelId).toBe('web')
    expect(removed).toHaveLength(0)
    expect(created).toHaveLength(0)
  })

  it('never removes offers when the log entry has no after snapshot', async () => {
    const offerA = offer('offer-a', 'web', { title: 'Before' })
    const later = offer('offer-b', 'retail')
    const harness = createHarness([{ ...offerA, title: 'After' }, later])
    const logEntry = { payload: { undo: { before: productSnapshot([offerA]) } } }
    await loadUpdateCommand().undo({ logEntry, ctx: harness.ctx })
    expect(harness.removed).toHaveLength(0)
    expect(harness.byId('offer-a')?.title).toBe('Before')
    expect(harness.byId('offer-b')).toBeDefined()
  })
})

describe('catalog.products.update redo — offers', () => {
  const editedChannelId = '44444444-4444-4444-8444-444444444444'
  const replacedChannelId = '55555555-5555-4555-8555-555555555555'
  const laterChannelId = '66666666-6666-4666-8666-666666666666'
  const editedBefore = offer('edited', editedChannelId, { title: 'Before edit' })
  const editedAfter = { ...editedBefore, title: 'After edit' }
  const deletedByUpdate = offer('deleted', replacedChannelId)
  const addedByUpdate = offer('added', laterChannelId)
  const input = {
    id: productId,
    title: 'New title',
    offers: [
      { channelId: editedChannelId, title: editedAfter.title },
      { channelId: laterChannelId, title: addedByUpdate.title },
    ],
  }

  function redoUpdate(
    harness: ReturnType<typeof createHarness>,
    logEntry: CommandUndoLogEntry,
    replayInput: ProductUpdateInput = input,
  ) {
    const handler = loadUpdateCommand()
    const ctx = harness.ctx as unknown as CommandRuntimeContext
    return handler.redo
      ? handler.redo({ input: replayInput, ctx, logEntry })
      : handler.execute(replayInput, ctx)
  }

  it('reapplies the original offer changes and keeps an independent offer', async () => {
    const later = offer('later', 'independent-channel', { title: 'Added independently' })
    const harness = createHarness([editedBefore, deletedByUpdate, later])
    const result = await redoUpdate(harness, {
      snapshotBefore: productSnapshot([editedBefore, deletedByUpdate]),
      snapshotAfter: productSnapshot([editedAfter, addedByUpdate], 'New title'),
    })
    expect(harness.byId('edited')?.title).toBe('After edit')
    expect(harness.byId('later')).toEqual(later)
    expect(harness.removed.map((row) => row.id)).toEqual(['deleted'])
    expect(harness.created.map((row) => row.id)).toEqual(['added'])
    expect(result).toEqual({ productId, updatedAt: expect.any(String) })
  })

  it('keeps restored offers with independently attached prices and removes unpriced offers', async () => {
    const unpriced = offer('unpriced', '77777777-7777-4777-8777-777777777777')
    const harness = createHarness([editedBefore, deletedByUpdate, unpriced], [], [deletedByUpdate, editedBefore])
    await redoUpdate(harness, {
      snapshotBefore: productSnapshot([editedBefore, deletedByUpdate, unpriced]),
      snapshotAfter: productSnapshot([editedAfter, addedByUpdate], 'New title'),
    })
    expect(harness.removed.map((row) => row.id)).toEqual([unpriced.id])
    expect(harness.byId(deletedByUpdate.id)).toEqual(deletedByUpdate)
    expect(harness.byId(editedBefore.id)?.title).toBe(editedAfter.title)
    expect(harness.created.map((row) => row.id)).toEqual([addedByUpdate.id])
    expect(findWithDecryption).toHaveBeenCalledWith(
      harness.em,
      expect.any(Function),
      { tenantId, organizationId, offer: { $in: [deletedByUpdate.id, unpriced.id] } },
      expect.any(Object),
      { tenantId, organizationId },
    )
  })

  it('preserves later edits and offers whose channels have since been taken', async () => {
    const editedLater = { ...editedBefore, title: 'Edited independently' }
    const deletedOfferEditedLater = { ...deletedByUpdate, title: 'Keep this edit' }
    const channelTaken = offer('later', laterChannelId)
    const harness = createHarness([editedLater, deletedOfferEditedLater, channelTaken])
    await redoUpdate(harness, {
      commandPayload: { undo: {
        before: productSnapshot([editedBefore, deletedByUpdate]),
        after: productSnapshot([editedAfter, addedByUpdate]),
      } },
    })
    expect(harness.byId('edited')).toEqual(editedLater)
    expect(harness.byId('deleted')).toEqual(deletedOfferEditedLater)
    expect(harness.byId('later')).toEqual(channelTaken)
    expect(harness.created).toHaveLength(0)
    expect(harness.removed).toHaveLength(0)
  })

  it('rejects redo with an offer list and incomplete history before writing', async () => {
    const harness = createHarness([editedBefore, deletedByUpdate])
    await expect(redoUpdate(harness, {
      snapshotAfter: productSnapshot([editedAfter, addedByUpdate]),
    })).rejects.toThrow('offer snapshots unavailable for product update redo')
    expect(harness.em.flush).not.toHaveBeenCalled()
    expect(harness.removed).toHaveLength(0)
  })

  it('rejects offer snapshots from a different organization before writing', async () => {
    const harness = createHarness([editedBefore, deletedByUpdate])
    await expect(redoUpdate(harness, {
      snapshotBefore: productSnapshot([editedBefore, deletedByUpdate]),
      snapshotAfter: { ...productSnapshot([editedAfter, addedByUpdate]), organizationId: 'other-organization' },
    })).rejects.toMatchObject({ status: 403 })
    expect(harness.em.flush).not.toHaveBeenCalled()
    expect(harness.removed).toHaveLength(0)
  })

  it('replays a scalar-only update without requiring offer snapshots', async () => {
    const harness = createHarness([editedBefore, deletedByUpdate])
    const handler = loadUpdateCommand()
    const ctx = harness.ctx as unknown as CommandRuntimeContext
    const replayInput = { id: productId, title: 'New title' }
    const result = await handler.redo?.({ input: replayInput, ctx, logEntry: {} })
    expect(result).toEqual({ productId, updatedAt: expect.any(String) })
    if (!result) throw new Error('Expected a redo result')
    expect(harness.em.find).not.toHaveBeenCalled()
    expect(harness.byId('edited')).toEqual(editedBefore)
    expect(harness.removed).toHaveLength(0)

    const later = offer('later', 'independent-channel')
    const before = productSnapshot([editedBefore, deletedByUpdate])
    const after = productSnapshot([editedBefore, deletedByUpdate, later], 'New title')
    const redoLog = await handler.buildLog?.({ input: replayInput, ctx, result, snapshots: { before, after } })
    expect(redoLog?.snapshotBefore).toEqual(before)
    expect(redoLog?.snapshotAfter).toEqual(after)
    const undoHarness = createHarness(after.offers)
    await handler.undo({ logEntry: redoLog, ctx: undoHarness.ctx })
    expect(undoHarness.removed).toHaveLength(0)
  })

  it('replays rewritten offer values from the logged input without replacing independent offers', async () => {
    const independent = offer('independent', '88888888-8888-4888-8888-888888888888')
    const harness = createHarness([editedBefore, deletedByUpdate, independent], [], [deletedByUpdate])
    const rewrittenOffers = input.offers.map((entry) => ({ ...entry, isActive: false }))

    await redoUpdate(harness, {
      commandPayload: { __redoInput: input },
      snapshotBefore: productSnapshot([editedBefore, deletedByUpdate]),
      snapshotAfter: productSnapshot([editedAfter, addedByUpdate]),
    }, { ...input, offers: rewrittenOffers })

    expect(harness.byId('edited')).toMatchObject({ title: editedAfter.title, isActive: false })
    expect(harness.created).toEqual([{ ...addedByUpdate, isActive: false }])
    expect(harness.byId('deleted')).toEqual(deletedByUpdate)
    expect(harness.byId('independent')).toEqual(independent)
    expect(harness.removed).toHaveLength(0)
  })

  it.each([
    { action: 'rewrites an affected offer in place', removeOffers: false },
    { action: 'omits the offer list', removeOffers: true },
  ])('honors a command interceptor that $action', async ({ removeOffers }) => {
    const { CommandBus } = jest.requireActual<typeof import('@open-mercato/shared/lib/commands/command-bus')>(
      '@open-mercato/shared/lib/commands/command-bus',
    )
    const { commandRegistry } = jest.requireActual<typeof import('@open-mercato/shared/lib/commands/registry')>(
      '@open-mercato/shared/lib/commands/registry',
    )
    const { registerCommandInterceptors } = jest.requireActual<typeof import('@open-mercato/shared/lib/commands/command-interceptor-store')>(
      '@open-mercato/shared/lib/commands/command-interceptor-store',
    )
    const handler = loadUpdateCommand()
    const unchanged = offer('unchanged', '77777777-7777-4777-8777-777777777777')
    const later = offer('later', '88888888-8888-4888-8888-888888888888')
    const harness = createHarness([editedBefore, deletedByUpdate, unchanged, later])
    const replayInput: ProductUpdateInput = structuredClone({
      ...input,
      offers: [...input.offers, { channelId: unchanged.channelId, title: unchanged.title }],
    })
    commandRegistry.register(handler as unknown as CommandHandler)
    registerCommandInterceptors([{
      moduleId: 'catalog',
      interceptors: [{
        id: 'catalog.test.offer-rewrite',
        targetCommand: handler.id,
        beforeExecute: async (currentInput) => {
          if (removeOffers) return { ok: true, modifiedInput: { offers: undefined } }
          const offers = (currentInput as typeof replayInput).offers
          const editedOffer = offers?.find((entry) => entry.channelId === editedChannelId)
          if (!offers || !editedOffer) throw new Error('Expected an offer to rewrite')
          editedOffer.isActive = false
          return {
            ok: true,
            modifiedInput: {
              offers: [
                ...offers.map((entry) => entry.channelId === unchanged.channelId
                  ? { ...entry, title: 'Outside the original delta' }
                  : entry),
                { channelId: later.channelId, title: 'Must not overwrite the later offer' },
              ],
            },
          }
        },
      }],
    }])

    try {
      const execution = await new CommandBus().execute(handler.id, {
        input: replayInput,
        ctx: harness.ctx as unknown as CommandRuntimeContext,
        redoLogEntry: {
          commandPayload: { __redoInput: replayInput },
          snapshotBefore: productSnapshot([editedBefore, deletedByUpdate, unchanged]),
          snapshotAfter: productSnapshot([editedAfter, addedByUpdate, unchanged]),
        },
      })
      expect(execution.result).toEqual({ productId, updatedAt: expect.any(String) })
      expect(await harness.em.findOne()).toMatchObject({ title: input.title })
      expect(harness.byId('unchanged')).toEqual(unchanged)
      expect(harness.byId('later')).toEqual(later)
      if (removeOffers) {
        expect(harness.byId('edited')).toEqual(editedBefore)
        expect(harness.created).toHaveLength(0)
        expect(harness.removed).toHaveLength(0)
      } else {
        expect(harness.byId('edited')).toMatchObject({ title: editedAfter.title, isActive: false })
        expect(harness.created).toEqual([addedByUpdate])
        expect(harness.removed.map((entry) => entry.id)).toEqual([deletedByUpdate.id])
      }
    } finally {
      registerCommandInterceptors([])
      commandRegistry.unregister(handler.id)
    }
  })

  it.each([true, false])('keeps an independent offer out of the next undo delta (present during replay: %s)', async (presentDuringReplay) => {
    const later = offer('later', 'independent-channel')
    const before = productSnapshot([editedBefore, deletedByUpdate])
    const after = productSnapshot([editedAfter, addedByUpdate])
    const harness = createHarness(presentDuringReplay ? [editedBefore, deletedByUpdate, later] : [editedBefore, deletedByUpdate])
    const handler = loadUpdateCommand()
    const ctx = harness.ctx as unknown as CommandRuntimeContext
    const result = await handler.redo?.({ input, ctx, logEntry: { snapshotBefore: before, snapshotAfter: after } })
    if (!result) throw new Error('Expected a redo result')
    const currentOffers = [editedAfter, addedByUpdate, later]
    const redoLog = await handler.buildLog?.({
      input,
      ctx,
      result,
      snapshots: { before, after: productSnapshot(currentOffers, 'New title') },
    })
    expect(redoLog).toBeDefined()

    const undoHarness = createHarness(currentOffers)
    await handler.undo({ logEntry: redoLog, ctx: undoHarness.ctx })
    expect(undoHarness.removed.map((entry) => entry.id)).toEqual(['added'])
    expect(undoHarness.created.map((entry) => entry.id)).toEqual(['deleted'])
    expect(undoHarness.byId('edited')?.title).toBe('Before edit')
  })
})
