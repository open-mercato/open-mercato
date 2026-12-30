const mockEmit = jest.fn(async (..._args: unknown[]) => undefined)
const mockReportError = jest.fn()

jest.mock('../../events', () => ({ emitAssistedSellingEvent: (...args: unknown[]) => mockEmit(...args) }))
jest.mock('../../lib/settings', () => ({ resolveEffectiveAssistedSellingSettings: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (key: string, fallback?: string) => fallback ?? key })),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn((em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, where: unknown, options?: unknown) =>
    em.findOne(entity, where, options),
  ),
}))

import { z } from 'zod'
import { registerTelemetryRuntime, type TelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  AssistedSellingMessage,
  AssistedSellingParticipant,
  AssistedSellingProposal,
  AssistedSellingThread,
} from '../../data/entities'
import { resolveEffectiveAssistedSellingSettings } from '../../lib/settings'
import { computeAssistedSellingRequestDigest } from '../../lib/requestDigest'
import { ORG_A, ORG_B, STORE, TENANT_A, participant, proposal, thread } from '../../lib/__tests__/conversationStore'
import { authorProposalCommand, reauthorProposalCommand, reauthorProposalForMergeRetarget, withdrawProposalCommand } from '../proposals'
import {
  REP_ID,
  THREAD_ID,
  createActionStore,
  makeActionCtx,
  makeRbac,
  participantUniqueViolation,
  settings,
  withApiKeyAuth,
} from './actionStore'

const resolveSettingsMock = resolveEffectiveAssistedSellingSettings as jest.MockedFunction<typeof resolveEffectiveAssistedSellingSettings>

export const PRODUCT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
export const NEW_CART_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
export const CUSTOMER_USER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const EXPIRES_AT = '2026-12-30T10:00:00.000Z'
const BUYER_CART_ID = `${THREAD_ID.slice(0, 35)}c`
const repUser = { id: REP_ID, tenantId: TENANT_A, deletedAt: null, name: 'Rep One' }
const lines = [{ productId: PRODUCT_ID, variantId: null, quantity: '2' }]
const input = { tenantId: TENANT_A, organizationIds: [ORG_A], threadId: THREAD_ID, lines, note: 'Four more get the tier', idempotencyKey: 'key-12345678' }
const digest = computeAssistedSellingRequestDigest({ lines, note: 'Four more get the tier' })
const assortmentScope = { mode: 'all' }
const resolvedBuyer = {
  tenantId: TENANT_A,
  organizationId: ORG_A,
  storeId: STORE,
  customerId: 'person-new',
  customerIds: ['person-new'],
  customerUserId: null,
  customerGroupIds: ['group-1'],
  priceKindId: 'kind-1',
  taxMode: 'gross',
  currencyCode: 'EUR',
  buyerDigest: 'digest-1',
  assortmentScope,
}

type CommandCall = { id: string; input: Record<string, unknown>; ctx: CommandRuntimeContext }

export function makeServices(overrides: {
  basket?: Record<string, unknown> | null
  cartService?: unknown
  storeContextService?: unknown
  create?: (input: Record<string, unknown>) => unknown
  reject?: (input: Record<string, unknown>) => unknown
} = {}) {
  const calls: CommandCall[] = []
  const basket = overrides.basket === undefined
    ? { id: BUYER_CART_ID, tenantId: TENANT_A, organizationId: ORG_A, storeId: STORE, kind: 'basket', status: 'active', customerId: null, customerUserId: null }
    : overrides.basket
  const cartService = overrides.cartService ?? {
    getForOrganizations: jest.fn(async () => basket),
    getProposalCartLines: jest.fn(async () => lines),
  }
  const storeContextService = overrides.storeContextService ?? { resolveForBuyer: jest.fn(async () => resolvedBuyer) }
  let created = 0
  const commandBus = {
    execute: jest.fn(async (id: string, options: { input: Record<string, unknown>; ctx: CommandRuntimeContext }) => {
      calls.push({ id, input: options.input, ctx: options.ctx })
      if (id === 'cart.proposal.create') {
        created += 1
        const result = overrides.create
          ? await overrides.create(options.input)
          : {
              proposalCartId: created === 1 ? NEW_CART_ID : `${NEW_CART_ID.slice(0, 35)}${created}`,
              tenantId: TENANT_A,
              organizationId: ORG_A,
              lines: [],
              totals: {},
              rejectedLines: [{ productId: 'other', variantId: null, reason: 'product_unavailable' }],
              expiresAt: EXPIRES_AT,
            }
        return { result }
      }
      if (id === 'cart.proposal.reject') {
        const result = overrides.reject
          ? await overrides.reject(options.input)
          : { proposalCartId: options.input.proposalCartId, status: 'abandoned', alreadyResolved: false }
        return { result }
      }
      throw new Error(`[internal] unexpected command ${id}`)
    }),
  }
  return {
    calls,
    cartService,
    storeContextService,
    services: { commandBus, cartService, storeContextService } as Record<string, unknown>,
    rejects: () => calls.filter((call) => call.id === 'cart.proposal.reject'),
    creates: () => calls.filter((call) => call.id === 'cart.proposal.create'),
  }
}

async function rejection(promise: Promise<unknown>) {
  const error = await promise.catch((err: unknown) => err)
  expect(isCrudHttpError(error)).toBe(true)
  return error as { status: number; body: Record<string, unknown> }
}

function idempotencyViolation(): Error {
  return Object.assign(
    new Error('duplicate key value violates unique constraint "assisted_selling_proposals_thread_idempotency_key_unique"'),
    { code: '23505', constraint: 'assisted_selling_proposals_thread_idempotency_key_unique' },
  )
}

function storedProposal(extra: Record<string, unknown> = {}) {
  return proposal('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', THREAD_ID, {
    status: 'published',
    idempotencyKey: input.idempotencyKey,
    requestDigest: digest,
    responseSnapshot: { proposalId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', proposalCartId: 'winner-cart', messageId: 'winner-message', expiresAt: EXPIRES_AT, rejectedLines: [] },
    ...extra,
  })
}

let unregisterTelemetry: () => void

beforeEach(() => {
  mockEmit.mockClear()
  mockReportError.mockReset()
  unregisterTelemetry = registerTelemetryRuntime({ reportError: mockReportError } as unknown as TelemetryRuntime)
  resolveSettingsMock.mockReset()
  resolveSettingsMock.mockResolvedValue(settings('rep'))
})

afterEach(() => {
  unregisterTelemetry()
})

describe('assisted_selling.proposal.author', () => {
  it('authors on the buyer basket, joins the rep, writes the proposal and its message, and counts it', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], users: [repUser] })
    const deps = makeServices()

    const result = await authorProposalCommand.execute(input, makeActionCtx({ em: store.em, services: deps.services }))

    expect(result).toEqual({
      proposalId: expect.any(String),
      proposalCartId: NEW_CART_ID,
      messageId: expect.any(String),
      expiresAt: EXPIRES_AT,
      rejectedLines: [{ productId: 'other', variantId: null, reason: 'product_unavailable' }],
      replayed: false,
    })
    const { replayed: _replayed, ...snapshot } = result
    expect(store.rows(AssistedSellingProposal)).toEqual([
      expect.objectContaining({
        id: result.proposalId,
        organizationId: ORG_A,
        threadId: THREAD_ID,
        proposalCartId: NEW_CART_ID,
        targetCartId: BUYER_CART_ID,
        authoredByActorType: 'rep',
        authoredByActorId: REP_ID,
        status: 'published',
        expiresAt: new Date(EXPIRES_AT),
        idempotencyKey: input.idempotencyKey,
        requestDigest: digest,
        responseSnapshot: snapshot,
      }),
    ])
    expect(store.rows(AssistedSellingMessage)).toEqual([
      expect.objectContaining({ id: result.messageId, proposalId: result.proposalId, body: 'Four more get the tier', bodyFormat: 'text' }),
    ])
    expect(store.rows(AssistedSellingParticipant)).toEqual([expect.objectContaining({ actorType: 'rep', actorId: REP_ID })])
    const [row] = store.rows(AssistedSellingThread)
    expect(row).toMatchObject({ liveProposalCount: 1, assignedActorId: REP_ID })
    expect((row.updatedAt as Date).getTime()).toBeGreaterThan(new Date('2026-12-01T10:00:00.000Z').getTime())
    expect(store.lockCalls()).toHaveLength(1)
    expect(deps.creates()).toEqual([
      {
        id: 'cart.proposal.create',
        input: {
          targetCartId: BUYER_CART_ID,
          lines,
          ttlSeconds: 259200,
          buyerContext: {
            customerId: 'person-new',
            customerIds: ['person-new'],
            customerGroupIds: ['group-1'],
            priceKindId: 'kind-1',
            taxMode: 'gross',
            currencyCode: 'EUR',
            buyerDigest: 'digest-1',
            assortmentScope,
          },
        },
        ctx: expect.objectContaining({ selectedOrganizationId: ORG_A, organizationScope: null }),
      },
    ])
    expect(deps.rejects()).toEqual([])
    expect(mockEmit.mock.calls.map((call) => call[0])).toEqual([
      'assisted_selling.participant.joined',
      'assisted_selling.proposal.published',
      'assisted_selling.message.posted',
    ])
    expect(mockEmit.mock.calls[1]).toEqual([
      'assisted_selling.proposal.published',
      { threadId: THREAD_ID, proposalId: result.proposalId, tenantId: TENANT_A, organizationId: ORG_A },
      { tenantId: TENANT_A, organizationId: ORG_A },
    ])
    expect(mockEmit.mock.calls[2][2]).toEqual({ tenantId: TENANT_A, organizationId: ORG_A })
  })

  it('writes an empty message body without a note and emits no join for a present rep', async () => {
    const store = createActionStore({
      threads: [thread(THREAD_ID, { assignedActorId: REP_ID })],
      participants: [participant('66666666-6666-4666-8666-666666666666', THREAD_ID, { actorType: 'rep', actorId: REP_ID })],
      users: [repUser],
    })
    const deps = makeServices()

    await authorProposalCommand.execute({ ...input, note: '   ' }, makeActionCtx({ em: store.em, services: deps.services }))

    expect(store.rows(AssistedSellingMessage)[0]).toMatchObject({ body: '', participantId: '66666666-6666-4666-8666-666666666666' })
    expect(store.rows(AssistedSellingProposal)[0].requestDigest).toBe(computeAssistedSellingRequestDigest({ lines, note: null }))
    expect(mockEmit.mock.calls.map((call) => call[0])).toEqual(['assisted_selling.proposal.published', 'assisted_selling.message.posted'])
  })

  it('authors in the thread organization when the caller selected another one', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], users: [repUser] })
    const deps = makeServices()
    const rbac = makeRbac(['assisted_selling.*', 'cart.*'])
    const ctx = { ...makeActionCtx({ em: store.em, rbac, services: deps.services }), selectedOrganizationId: ORG_B, organizationIds: [ORG_A, ORG_B] }

    await authorProposalCommand.execute({ ...input, organizationIds: [ORG_A, ORG_B] }, ctx as CommandRuntimeContext)

    expect(rbac.userHasAllFeatures).toHaveBeenCalledWith(REP_ID, ['assisted_selling.proposals.author', 'cart.proposals.author'], { tenantId: TENANT_A, organizationId: ORG_A })
    expect(deps.creates()[0].ctx).toMatchObject({ selectedOrganizationId: ORG_A, organizationScope: null })
    expect(deps.cartService).toMatchObject({ getForOrganizations: expect.any(Function) })
    expect((deps.cartService as { getForOrganizations: jest.Mock }).getForOrganizations).toHaveBeenCalledWith({
      tenantId: TENANT_A,
      organizationIds: [ORG_A],
      cartId: BUYER_CART_ID,
    })
  })

  it('passes the basket customerUserId alone to resolveForBuyer', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], users: [repUser] })
    const deps = makeServices({
      basket: { id: BUYER_CART_ID, tenantId: TENANT_A, organizationId: ORG_A, storeId: STORE, kind: 'basket', status: 'active', customerId: 'person-stale', customerUserId: CUSTOMER_USER_ID },
    })

    await authorProposalCommand.execute(input, makeActionCtx({ em: store.em, services: deps.services }))

    expect((deps.storeContextService as { resolveForBuyer: jest.Mock }).resolveForBuyer).toHaveBeenCalledWith({
      tenantId: TENANT_A,
      organizationId: ORG_A,
      storeId: STORE,
      customerUserId: CUSTOMER_USER_ID,
    })
  })

  it('answers a replay with the stored snapshot before the mode check and any cart call', async () => {
    resolveSettingsMock.mockResolvedValue(settings('off'))
    const stored = storedProposal()
    const store = createActionStore({ threads: [thread(THREAD_ID, { status: 'closed' })], proposals: [stored] })
    const deps = makeServices()

    const result = await authorProposalCommand.execute(input, makeActionCtx({ em: store.em, services: deps.services }))

    expect(result).toEqual({ ...(stored.responseSnapshot as Record<string, unknown>), replayed: true })
    expect(resolveSettingsMock).not.toHaveBeenCalled()
    expect(deps.calls).toEqual([])
  })

  it('answers 409 idempotency_key_mismatch for the same key with another body', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], proposals: [storedProposal({ requestDigest: 'other' })] })
    const deps = makeServices()

    const error = await rejection(authorProposalCommand.execute(input, makeActionCtx({ em: store.em, services: deps.services })))

    expect(error).toMatchObject({ status: 409, body: { code: 'idempotency_key_mismatch' } })
    expect(deps.calls).toEqual([])
  })

  it('answers 409 thread_closed on a closed thread and 409 assisted_selling_unavailable under off, before any cart call', async () => {
    const closed = createActionStore({ threads: [thread(THREAD_ID, { status: 'closed' })] })
    const closedDeps = makeServices()
    expect(await rejection(authorProposalCommand.execute(input, makeActionCtx({ em: closed.em, services: closedDeps.services })))).toMatchObject({
      status: 409,
      body: { code: 'thread_closed' },
    })

    resolveSettingsMock.mockResolvedValue(settings('off'))
    const off = createActionStore({ threads: [thread(THREAD_ID)] })
    const offDeps = makeServices()
    expect(await rejection(authorProposalCommand.execute(input, makeActionCtx({ em: off.em, services: offDeps.services })))).toMatchObject({
      status: 409,
      body: { code: 'assisted_selling_unavailable' },
    })
    expect((offDeps.cartService as { getForOrganizations: jest.Mock }).getForOrganizations).not.toHaveBeenCalled()
    expect(closedDeps.calls).toEqual([])
    expect(offDeps.calls).toEqual([])
  })

  it("answers a zod too_big on lines with the store's limit before any cart call", async () => {
    resolveSettingsMock.mockResolvedValue({ ...settings('rep'), maxProposalLines: 1 })
    const store = createActionStore({ threads: [thread(THREAD_ID)] })
    const deps = makeServices()

    const error = await authorProposalCommand
      .execute({ ...input, lines: [...lines, { productId: PRODUCT_ID, variantId: null, quantity: '1' }] }, makeActionCtx({ em: store.em, services: deps.services }))
      .catch((err: unknown) => err)

    expect(error).toBeInstanceOf(z.ZodError)
    expect((error as z.ZodError).issues).toEqual([expect.objectContaining({ code: 'too_big', maximum: 1, path: ['lines'] })])
    expect((deps.cartService as { getForOrganizations: jest.Mock }).getForOrganizations).not.toHaveBeenCalled()
  })

  it.each([
    ['no getForOrganizations', { cartService: {} }, 503, 'cart_read_unavailable'],
    ['no basket', { basket: null }, 404, 'cart_not_found'],
    ['a basket of another store', { basket: { id: BUYER_CART_ID, tenantId: TENANT_A, organizationId: ORG_A, storeId: 'other', kind: 'basket', status: 'active', customerId: null, customerUserId: null } }, 503, 'assortment_scope_unavailable'],
    ['no storeContextService method', { storeContextService: {} }, 503, 'assortment_scope_unavailable'],
    ['a failing resolveForBuyer', { storeContextService: { resolveForBuyer: jest.fn(async () => { throw new Error('store_misconfigured') }) } }, 503, 'assortment_scope_unavailable'],
    ['no assortmentScope', { storeContextService: { resolveForBuyer: jest.fn(async () => ({ ...resolvedBuyer, assortmentScope: undefined })) } }, 503, 'assortment_scope_unavailable'],
  ])('fails closed with %s and creates nothing', async (_name, overrides, status, code) => {
    const store = createActionStore({ threads: [thread(THREAD_ID)] })
    const deps = makeServices(overrides as Parameters<typeof makeServices>[0])

    const error = await rejection(authorProposalCommand.execute(input, makeActionCtx({ em: store.em, services: deps.services })))

    expect(error).toMatchObject({ status, body: { code } })
    expect(deps.calls).toEqual([])
    expect(store.rows(AssistedSellingProposal)).toEqual([])
  })

  it('passes proposal_empty through with the rejected lines and writes nothing', async () => {
    const rejectedLines = [{ productId: PRODUCT_ID, variantId: null, reason: 'variant_required' }]
    const store = createActionStore({ threads: [thread(THREAD_ID)] })
    const deps = makeServices({
      create: () => {
        throw new CrudHttpError(422, { error: '[internal] proposal_empty', code: 'proposal_empty', rejectedLines })
      },
    })

    const error = await rejection(authorProposalCommand.execute(input, makeActionCtx({ em: store.em, services: deps.services })))

    expect(error).toMatchObject({ status: 422, body: { error: 'assisted_selling.errors.proposal_empty', code: 'proposal_empty', rejectedLines } })
    expect(store.rows(AssistedSellingProposal)).toEqual([])
    expect(store.rows(AssistedSellingThread)[0].liveProposalCount).toBe(0)
  })

  it('rejects the new proposal cart in the thread organization when the local write fails', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], users: [repUser] })
    const deps = makeServices()
    const failure = new Error('connection lost')
    store.failNextFlush(failure)

    const error = await authorProposalCommand.execute(input, makeActionCtx({ em: store.em, services: deps.services })).catch((err: unknown) => err)

    expect(error).toBe(failure)
    expect(deps.rejects()).toEqual([
      {
        id: 'cart.proposal.reject',
        input: { proposalCartId: NEW_CART_ID, tenantId: TENANT_A, organizationId: ORG_A, rejectedBy: 'author' },
        ctx: expect.objectContaining({ selectedOrganizationId: ORG_A, organizationScope: null }),
      },
    ])
    expect(store.rows(AssistedSellingProposal)).toEqual([])
    expect(store.rows(AssistedSellingThread)[0].liveProposalCount).toBe(0)
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('reports and swallows a failed compensation', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], users: [repUser] })
    const rejectFailure = new Error('cart down')
    const deps = makeServices({ reject: () => { throw rejectFailure } })
    const failure = new Error('connection lost')
    store.failNextFlush(failure)

    const error = await authorProposalCommand.execute(input, makeActionCtx({ em: store.em, services: deps.services })).catch((err: unknown) => err)

    expect(error).toBe(failure)
    expect(mockReportError).toHaveBeenCalledWith(expect.anything(), { module: 'assisted_selling', code: 'assisted_selling.proposal_cart_compensation_failed' })
  })

  it('preserves the original write failure when compensation and the telemetry reporter both fail', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], users: [repUser] })
    const deps = makeServices({ reject: () => { throw new Error('cart down') } })
    const failure = new Error('connection lost')
    store.failNextFlush(failure)
    mockReportError.mockImplementation(() => { throw new Error('telemetry sink down') })

    const error = await authorProposalCommand.execute(input, makeActionCtx({ em: store.em, services: deps.services })).catch((err: unknown) => err)

    expect(error).toBe(failure)
    expect(store.rows(AssistedSellingProposal)).toEqual([])
    expect(store.rows(AssistedSellingThread)[0].liveProposalCount).toBe(0)
    expect(mockReportError).toHaveBeenCalledWith(expect.anything(), { module: 'assisted_selling', code: 'assisted_selling.proposal_cart_compensation_failed' })
  })

  it('replays the idempotency winner when redundant-cart rejection and telemetry both fail', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], users: [repUser] })
    const deps = makeServices({ reject: () => { throw new Error('cart down') } })
    const winner = storedProposal()
    store.failNextFlush(idempotencyViolation())
    store.afterNextRollback(() => store.rows(AssistedSellingProposal).push(winner))
    mockReportError.mockImplementation(() => { throw new Error('telemetry sink down') })

    const result = await authorProposalCommand.execute(input, makeActionCtx({ em: store.em, services: deps.services }))

    expect(result).toEqual({ ...(winner.responseSnapshot as Record<string, unknown>), replayed: true })
    expect(store.rows(AssistedSellingProposal)).toEqual([winner])
    expect(mockReportError).toHaveBeenCalledWith(expect.anything(), { module: 'assisted_selling', code: 'assisted_selling.proposal_cart_compensation_failed' })
  })

  it('keeps the cart of a write whose commit landed but lost its acknowledgement, emits its implicit join once, and replays it on retry', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], users: [repUser] })
    const deps = makeServices()
    store.failNextCommitAcknowledgement(new Error('connection lost during commit'))
    const ctx = makeActionCtx({ em: store.em, services: deps.services })

    const result = await authorProposalCommand.execute(input, ctx)

    expect(result).toMatchObject({ proposalCartId: NEW_CART_ID, replayed: false })
    expect(deps.rejects()).toEqual([])
    expect(store.rows(AssistedSellingProposal)).toEqual([
      expect.objectContaining({ id: result.proposalId, proposalCartId: NEW_CART_ID, status: 'published' }),
    ])
    const [joinedRep] = store.rows(AssistedSellingParticipant)
    expect(joinedRep).toMatchObject({ actorType: 'rep', actorId: REP_ID })
    expect(store.rows(AssistedSellingThread)[0]).toMatchObject({ liveProposalCount: 1, assignedActorId: REP_ID })
    expect(mockEmit.mock.calls.map((call) => call[0])).toEqual([
      'assisted_selling.participant.joined',
      'assisted_selling.proposal.published',
      'assisted_selling.message.posted',
    ])
    expect(mockEmit.mock.calls[0][1]).toEqual({ threadId: THREAD_ID, participantId: joinedRep.id, tenantId: TENANT_A, organizationId: ORG_A })
    expect(mockEmit.mock.calls[1][1]).toMatchObject({ proposalId: result.proposalId })
    expect(mockEmit.mock.calls[2][1]).toMatchObject({ messageId: result.messageId })

    const retried = await authorProposalCommand.execute(input, ctx)

    expect(retried).toEqual({ ...result, replayed: true })
    expect(deps.creates()).toHaveLength(1)
    expect(deps.rejects()).toEqual([])
    expect(store.rows(AssistedSellingThread)[0].liveProposalCount).toBe(1)
    expect(mockEmit).toHaveBeenCalledTimes(3)
  })

  it('emits no join when an already-joined rep loses the acknowledgement of a landed write, nor on retry', async () => {
    const presentRepId = '66666666-6666-4666-8666-666666666666'
    const store = createActionStore({
      threads: [thread(THREAD_ID, { assignedActorId: REP_ID })],
      participants: [participant(presentRepId, THREAD_ID, { actorType: 'rep', actorId: REP_ID })],
      users: [repUser],
    })
    const deps = makeServices()
    store.failNextCommitAcknowledgement(new Error('connection lost during commit'))
    const ctx = makeActionCtx({ em: store.em, services: deps.services })

    const result = await authorProposalCommand.execute(input, ctx)

    expect(result).toMatchObject({ proposalCartId: NEW_CART_ID, replayed: false })
    expect(store.rows(AssistedSellingMessage)).toEqual([expect.objectContaining({ id: result.messageId, participantId: presentRepId })])
    expect(mockEmit.mock.calls.map((call) => call[0])).toEqual(['assisted_selling.proposal.published', 'assisted_selling.message.posted'])

    const retried = await authorProposalCommand.execute(input, ctx)

    expect(retried).toEqual({ ...result, replayed: true })
    expect(mockEmit).toHaveBeenCalledTimes(2)
  })

  it('leaves the cart and rethrows when the outcome of a failed write cannot be read', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], users: [repUser] })
    const deps = makeServices()
    const failure = new Error('connection lost')
    store.failNextFlush(failure)
    store.afterNextRollback(() => store.failNextFindOne(new Error('database unreachable')))

    const error = await authorProposalCommand.execute(input, makeActionCtx({ em: store.em, services: deps.services })).catch((err: unknown) => err)

    expect(error).toBe(failure)
    expect(deps.rejects()).toEqual([])
    expect(mockReportError).toHaveBeenCalledWith(expect.anything(), { module: 'assisted_selling', code: 'assisted_selling.proposal_write_outcome_unknown' })
  })

  it.each([
    ['closed', { status: 'closed' }, 409, 'thread_closed'],
    ['erased', { deletedAt: new Date('2026-12-02T00:00:00.000Z') }, 404, 'thread_not_found'],
  ])('compensates when the thread was %s under the lock', async (_name, change, status, code) => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], users: [repUser] })
    const deps = makeServices()
    store.beforeNextLock(() => Object.assign(store.rows(AssistedSellingThread)[0], change))

    const error = await rejection(authorProposalCommand.execute(input, makeActionCtx({ em: store.em, services: deps.services })))

    expect(error).toMatchObject({ status, body: { code } })
    expect(deps.rejects()).toHaveLength(1)
    expect(store.rows(AssistedSellingProposal)).toEqual([])
  })

  it('answers a lost idempotency race as a replay of the winner and rejects its own cart', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], users: [repUser] })
    const deps = makeServices()
    const winner = storedProposal()
    store.failNextFlush(idempotencyViolation())
    store.afterNextRollback(() => store.rows(AssistedSellingProposal).push(winner))

    const result = await authorProposalCommand.execute(input, makeActionCtx({ em: store.em, services: deps.services }))

    expect(result).toEqual({ ...(winner.responseSnapshot as Record<string, unknown>), replayed: true })
    expect(deps.rejects().map((call) => call.input.proposalCartId)).toEqual([NEW_CART_ID])
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('answers 409 idempotency_key_mismatch when the race winner carried another body', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], users: [repUser] })
    const deps = makeServices()
    store.failNextFlush(idempotencyViolation())
    store.afterNextRollback(() => store.rows(AssistedSellingProposal).push(storedProposal({ requestDigest: 'other' })))

    const error = await rejection(authorProposalCommand.execute(input, makeActionCtx({ em: store.em, services: deps.services })))

    expect(error).toMatchObject({ status: 409, body: { code: 'idempotency_key_mismatch' } })
    expect(deps.rejects()).toHaveLength(1)
  })

  it('treats a winner found under the lock as a replay and rejects its own cart', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], users: [repUser] })
    const deps = makeServices()
    const winner = storedProposal()
    store.beforeNextLock(() => store.rows(AssistedSellingProposal).push(winner))

    const result = await authorProposalCommand.execute(input, makeActionCtx({ em: store.em, services: deps.services }))

    expect(result.replayed).toBe(true)
    expect(deps.rejects()).toHaveLength(1)
    expect(store.rows(AssistedSellingProposal)).toEqual([winner])
    expect(store.rows(AssistedSellingThread)[0].liveProposalCount).toBe(0)
  })

  it('retries once after a lost participant race without compensating (#9359)', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], users: [repUser] })
    const deps = makeServices()
    store.failNextFlush(participantUniqueViolation())
    store.afterNextRollback(() =>
      store.rows(AssistedSellingParticipant).push(participant('77777777-7777-4777-8777-77777777777a', THREAD_ID, { actorType: 'rep', actorId: REP_ID })),
    )

    const result = await authorProposalCommand.execute(input, makeActionCtx({ em: store.em, services: deps.services }))

    expect(result.replayed).toBe(false)
    expect(deps.creates()).toHaveLength(1)
    expect(deps.rejects()).toEqual([])
    expect(store.rows(AssistedSellingParticipant)).toHaveLength(1)
    expect(store.rows(AssistedSellingMessage)[0].participantId).toBe('77777777-7777-4777-8777-77777777777a')
    expect(store.rows(AssistedSellingThread)[0].liveProposalCount).toBe(1)
  })

  it('authors as the user an API key acts for and refuses a key without one (D-AS3-2)', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID)], users: [repUser] })
    const deps = makeServices()

    await authorProposalCommand.execute(input, withApiKeyAuth(makeActionCtx({ em: store.em, services: deps.services }), REP_ID))
    expect(store.rows(AssistedSellingProposal)[0].authoredByActorId).toBe(REP_ID)

    const other = createActionStore({ threads: [thread(THREAD_ID)] })
    const otherDeps = makeServices()
    const error = await rejection(authorProposalCommand.execute(input, withApiKeyAuth(makeActionCtx({ em: other.em, services: otherDeps.services }), null)))
    expect(error).toMatchObject({ status: 403, body: { code: 'forbidden' } })
    expect(otherDeps.calls).toEqual([])
  })

  it('answers 404 for a thread outside the caller organizations before the feature check, and 403 without a feature', async () => {
    const store = createActionStore({ threads: [thread(THREAD_ID, { organizationId: ORG_B })] })
    const rbac = makeRbac([])
    const deps = makeServices()
    expect(await rejection(authorProposalCommand.execute(input, makeActionCtx({ em: store.em, rbac, services: deps.services })))).toMatchObject({
      status: 404,
      body: { code: 'thread_not_found' },
    })
    expect(rbac.userHasAllFeatures).not.toHaveBeenCalled()

    const own = createActionStore({ threads: [thread(THREAD_ID)] })
    const missingCart = makeRbac(['assisted_selling.*'])
    expect(await rejection(authorProposalCommand.execute(input, makeActionCtx({ em: own.em, rbac: missingCart, services: deps.services })))).toMatchObject({
      status: 403,
    })
    expect(deps.calls).toEqual([])
  })
})

describe('assisted_selling.proposal.withdraw', () => {
  const PROPOSAL_ID = 'f0f0f0f0-f0f0-4f0f-8f0f-f0f0f0f0f0f0'
  const VERSION = '2026-12-01T10:00:00.000Z'
  const withdrawInput = { tenantId: TENANT_A, organizationIds: [ORG_A], proposalId: PROPOSAL_ID }
  const live = (extra: Record<string, unknown> = {}) => proposal(PROPOSAL_ID, THREAD_ID, { status: 'published', rejectionReason: null, ...extra })

  function seeded(options: { proposal?: Record<string, unknown>; thread?: Record<string, unknown> | null } = {}) {
    return createActionStore({
      threads: options.thread === null ? [] : [thread(THREAD_ID, { liveProposalCount: 1, ...(options.thread ?? {}) })],
      proposals: [live(options.proposal)],
    })
  }

  it('rejects the cart first, then claims the row, decrements the count and emits', async () => {
    const store = seeded()
    const deps = makeServices()

    const result = await withdrawProposalCommand.execute({ ...withdrawInput, updatedAt: VERSION }, makeActionCtx({ em: store.em, services: deps.services }))

    expect(result).toEqual({ proposalId: PROPOSAL_ID, threadId: THREAD_ID, organizationId: ORG_A, status: 'withdrawn', updatedAt: expect.any(String) })
    expect(deps.calls.map((call) => call.id)).toEqual(['cart.proposal.reject'])
    expect(deps.rejects()[0]).toEqual({
      id: 'cart.proposal.reject',
      input: { proposalCartId: `${PROPOSAL_ID.slice(0, 35)}d`, tenantId: TENANT_A, organizationId: ORG_A, rejectedBy: 'author' },
      ctx: expect.objectContaining({ selectedOrganizationId: ORG_A, organizationScope: null }),
    })
    expect(store.rows(AssistedSellingProposal)[0]).toMatchObject({ status: 'withdrawn', resolvedAt: new Date(result.updatedAt), updatedAt: new Date(result.updatedAt) })
    expect(store.rows(AssistedSellingThread)[0].liveProposalCount).toBe(0)
    expect(mockEmit.mock.calls).toEqual([
      [
        'assisted_selling.proposal.withdrawn',
        { threadId: THREAD_ID, proposalId: PROPOSAL_ID, tenantId: TENANT_A, organizationId: ORG_A },
        { tenantId: TENANT_A, organizationId: ORG_A },
      ],
    ])
  })

  it('needs no version, and answers 409 for a stale one from the body or the header', async () => {
    const store = seeded()
    await withdrawProposalCommand.execute(withdrawInput, makeActionCtx({ em: store.em, services: makeServices().services }))
    expect(store.rows(AssistedSellingProposal)[0].status).toBe('withdrawn')

    const stale = seeded()
    const staleDeps = makeServices()
    expect((await rejection(withdrawProposalCommand.execute({ ...withdrawInput, updatedAt: '2026-11-30T10:00:00.000Z' }, makeActionCtx({ em: stale.em, services: staleDeps.services })))).status).toBe(409)
    const request = new Request('http://localhost', { headers: { 'x-om-ext-optimistic-lock-expected-updated-at': '2026-11-30T10:00:00.000Z' } })
    expect((await rejection(withdrawProposalCommand.execute(withdrawInput, makeActionCtx({ em: stale.em, request, services: staleDeps.services })))).status).toBe(409)
    expect(staleDeps.calls).toEqual([])
    expect(stale.rows(AssistedSellingProposal)[0].status).toBe('published')
  })

  it.each(['withdrawn', 'superseded', 'accepted', 'expired', 'rejected'])('answers 409 proposal_not_live for a %s proposal before any cart call', async (status) => {
    const store = seeded({ proposal: { status } })
    const deps = makeServices()

    const error = await rejection(withdrawProposalCommand.execute(withdrawInput, makeActionCtx({ em: store.em, services: deps.services })))

    expect(error).toMatchObject({ status: 409, body: { code: 'proposal_not_live', status } })
    expect(deps.calls).toEqual([])
  })

  it('answers 409 proposal_already_resolved with the cart status when another ending won, writing nothing', async () => {
    const store = seeded()
    const deps = makeServices({ reject: (rejectInput) => ({ proposalCartId: rejectInput.proposalCartId, status: 'merged', alreadyResolved: true }) })

    const error = await rejection(withdrawProposalCommand.execute(withdrawInput, makeActionCtx({ em: store.em, services: deps.services })))

    expect(error).toMatchObject({ status: 409, body: { code: 'proposal_already_resolved', status: 'merged' } })
    expect(store.rows(AssistedSellingProposal)[0].status).toBe('published')
    expect(store.rows(AssistedSellingThread)[0].liveProposalCount).toBe(1)
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('resumes when its own earlier reject already left the cart abandoned', async () => {
    const store = seeded()
    const deps = makeServices({ reject: (rejectInput) => ({ proposalCartId: rejectInput.proposalCartId, status: 'abandoned', alreadyResolved: true }) })

    await withdrawProposalCommand.execute(withdrawInput, makeActionCtx({ em: store.em, services: deps.services }))

    expect(store.rows(AssistedSellingProposal)[0].status).toBe('withdrawn')
    expect(store.rows(AssistedSellingThread)[0].liveProposalCount).toBe(0)
  })

  it('answers 409 proposal_not_live with the current status when it loses the claim, without decrementing or emitting', async () => {
    const store = seeded()
    const deps = makeServices()
    store.beforeNextNativeUpdate(() => Object.assign(store.rows(AssistedSellingProposal)[0], { status: 'withdrawn' }))

    const error = await rejection(withdrawProposalCommand.execute(withdrawInput, makeActionCtx({ em: store.em, services: deps.services })))

    expect(error).toMatchObject({ status: 409, body: { code: 'proposal_not_live', status: 'withdrawn' } })
    expect(store.rows(AssistedSellingThread)[0].liveProposalCount).toBe(1)
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('withdraws on a closed thread and on an erased thread (D-AS3-1 B)', async () => {
    const closed = seeded({ thread: { status: 'closed' } })
    await withdrawProposalCommand.execute(withdrawInput, makeActionCtx({ em: closed.em, services: makeServices().services }))
    expect(closed.rows(AssistedSellingProposal)[0].status).toBe('withdrawn')

    const erased = seeded({ thread: null })
    await withdrawProposalCommand.execute(withdrawInput, makeActionCtx({ em: erased.em, services: makeServices().services }))
    expect(erased.rows(AssistedSellingProposal)[0].status).toBe('withdrawn')
  })

  it('passes a cart error through the mapping and writes nothing', async () => {
    const store = seeded()
    const deps = makeServices({ reject: () => { throw new CrudHttpError(404, { error: '[internal] gone' }) } })

    const error = await rejection(withdrawProposalCommand.execute(withdrawInput, makeActionCtx({ em: store.em, services: deps.services })))

    expect(error).toMatchObject({ status: 404, body: { code: 'cart_not_found' } })
    expect(store.rows(AssistedSellingProposal)[0].status).toBe('published')
  })

  it('answers 404 proposal_not_found for another organization, another tenant and an erased row, before the feature check', async () => {
    const rbac = makeRbac([])
    for (const extra of [{ organizationId: ORG_B }, { tenantId: 'aaaaaaaa-0000-4000-8000-000000000000' }, { deletedAt: new Date() }]) {
      const store = seeded({ proposal: extra })
      const error = await rejection(withdrawProposalCommand.execute(withdrawInput, makeActionCtx({ em: store.em, rbac, services: makeServices().services })))
      expect(error).toMatchObject({ status: 404, body: { code: 'proposal_not_found' } })
    }
    expect(rbac.userHasAllFeatures).not.toHaveBeenCalled()
  })

  it('checks the features in the proposal organization', async () => {
    const store = seeded({ proposal: { organizationId: ORG_B } })
    const rbac = makeRbac(['assisted_selling.*', 'cart.*'])
    const ctx = { ...makeActionCtx({ em: store.em, rbac, services: makeServices().services }), selectedOrganizationId: ORG_A }

    await withdrawProposalCommand.execute({ ...withdrawInput, organizationIds: [ORG_A, ORG_B] }, ctx as CommandRuntimeContext)

    expect(rbac.userHasAllFeatures).toHaveBeenCalledWith(REP_ID, ['assisted_selling.proposals.author', 'cart.proposals.author'], { tenantId: TENANT_A, organizationId: ORG_B })
  })

  it('withdraws as the user an API key acts for and refuses a key without one', async () => {
    const store = seeded()
    await withdrawProposalCommand.execute(withdrawInput, withApiKeyAuth(makeActionCtx({ em: store.em, services: makeServices().services }), REP_ID))
    expect(store.rows(AssistedSellingProposal)[0].status).toBe('withdrawn')

    const other = seeded()
    const error = await rejection(withdrawProposalCommand.execute(withdrawInput, withApiKeyAuth(makeActionCtx({ em: other.em, services: makeServices().services }), null)))
    expect(error).toMatchObject({ status: 403, body: { code: 'forbidden' } })
  })
})

describe('assisted_selling.proposal.reauthor', () => {
  const OLD_ID = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1'
  const OLD_CART = `${OLD_ID.slice(0, 35)}d`
  const reauthorInput = { tenantId: TENANT_A, organizationIds: [ORG_A], proposalId: OLD_ID, idempotencyKey: 'reauthor-1234' }
  const reauthorDigest = computeAssistedSellingRequestDigest({ reauthorOf: OLD_ID, note: null })

  function seeded(options: { old?: Record<string, unknown>; thread?: Record<string, unknown> | null; proposals?: Record<string, unknown>[] } = {}) {
    const old = proposal(OLD_ID, THREAD_ID, { status: 'published', rejectionReason: null, supersededByProposalId: null, ...(options.old ?? {}) })
    const live = old.status === 'published' ? 1 : 0
    return createActionStore({
      threads: options.thread === null ? [] : [thread(THREAD_ID, { liveProposalCount: live, ...(options.thread ?? {}) })],
      proposals: [old, ...(options.proposals ?? [])],
      users: [repUser],
    })
  }

  const oldRow = (store: ReturnType<typeof seeded>) => store.rows(AssistedSellingProposal).find((row) => row.id === OLD_ID) as Record<string, unknown>
  const successors = (store: ReturnType<typeof seeded>) => store.rows(AssistedSellingProposal).filter((row) => row.id !== OLD_ID)

  it('rejects the live old cart first, authors with its lines for the caller, links and supersedes it, and keeps the count', async () => {
    const store = seeded()
    const deps = makeServices()

    const result = await reauthorProposalCommand.execute(reauthorInput, makeActionCtx({ em: store.em, services: deps.services }))

    expect(deps.calls.map((call) => call.id)).toEqual(['cart.proposal.reject', 'cart.proposal.create'])
    expect(deps.rejects()[0].input).toEqual({ proposalCartId: OLD_CART, tenantId: TENANT_A, organizationId: ORG_A, rejectedBy: 'author' })
    expect(deps.creates()[0].input).toMatchObject({ targetCartId: BUYER_CART_ID, lines })
    expect(result).toMatchObject({ proposalCartId: NEW_CART_ID, replayed: false, previousProposalId: OLD_ID, organizationId: ORG_A })
    expect(oldRow(store)).toMatchObject({ status: 'superseded', supersededByProposalId: result.proposalId })
    expect(successors(store)).toEqual([expect.objectContaining({ id: result.proposalId, authoredByActorId: REP_ID, status: 'published', requestDigest: reauthorDigest })])
    expect(store.rows(AssistedSellingThread)[0].liveProposalCount).toBe(1)
    expect(mockEmit.mock.calls.map((call) => call[0])).toEqual([
      'assisted_selling.participant.joined',
      'assisted_selling.proposal.published',
      'assisted_selling.message.posted',
      'assisted_selling.proposal.superseded',
    ])
    expect(mockEmit.mock.calls[3]).toEqual([
      'assisted_selling.proposal.superseded',
      { threadId: THREAD_ID, proposalId: OLD_ID, tenantId: TENANT_A, organizationId: ORG_A },
      { tenantId: TENANT_A, organizationId: ORG_A },
    ])
  })

  it.each(['withdrawn', 'expired', 'rejected', 'superseded'])('links a %s old row without rejecting it and keeps its status', async (status) => {
    const store = seeded({ old: { status } })
    const deps = makeServices()

    const result = await reauthorProposalCommand.execute(reauthorInput, makeActionCtx({ em: store.em, services: deps.services }))

    expect(deps.rejects()).toEqual([])
    expect(oldRow(store)).toMatchObject({ status, supersededByProposalId: result.proposalId })
    expect(store.rows(AssistedSellingThread)[0].liveProposalCount).toBe(1)
    expect(mockEmit.mock.calls.map((call) => call[0])).not.toContain('assisted_selling.proposal.superseded')
  })

  it.each([
    ['accepted', { old: { status: 'accepted' } }, 'proposal_already_accepted'],
    ['already superseded', { old: { status: 'withdrawn', supersededByProposalId: 'b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2' } }, 'proposal_already_superseded'],
    ['on a closed thread', { thread: { status: 'closed' } }, 'thread_closed'],
  ])('answers 409 when the old proposal is %s, writing nothing', async (_name, options, code) => {
    const store = seeded(options)
    const deps = makeServices()

    const error = await rejection(reauthorProposalCommand.execute(reauthorInput, makeActionCtx({ em: store.em, services: deps.services })))

    expect(error).toMatchObject({ status: 409, body: { code } })
    expect(deps.calls).toEqual([])
    expect(successors(store)).toEqual([])
  })

  it('answers 404 proposal_not_found when the thread was erased', async () => {
    const store = seeded({ thread: null })
    const error = await rejection(reauthorProposalCommand.execute(reauthorInput, makeActionCtx({ em: store.em, services: makeServices().services })))
    expect(error).toMatchObject({ status: 404, body: { code: 'proposal_not_found' } })
  })

  it('runs the pre-checks without writing, so a refusal leaves the live old offer alone', async () => {
    resolveSettingsMock.mockResolvedValue(settings('off'))
    const off = seeded()
    const offDeps = makeServices()
    expect(await rejection(reauthorProposalCommand.execute(reauthorInput, makeActionCtx({ em: off.em, services: offDeps.services })))).toMatchObject({
      status: 409,
      body: { code: 'assisted_selling_unavailable' },
    })
    expect(offDeps.calls).toEqual([])
    expect(oldRow(off).status).toBe('published')

    resolveSettingsMock.mockResolvedValue(settings('rep'))
    const purged = seeded()
    const purgedDeps = makeServices({ cartService: { getForOrganizations: jest.fn(), getProposalCartLines: jest.fn(async () => []) } })
    expect(await rejection(reauthorProposalCommand.execute(reauthorInput, makeActionCtx({ em: purged.em, services: purgedDeps.services })))).toMatchObject({
      status: 422,
      body: { code: 'proposal_empty', rejectedLines: [] },
    })
    const unreadable = seeded()
    const unreadableDeps = makeServices({ cartService: { getForOrganizations: jest.fn() } })
    expect(await rejection(reauthorProposalCommand.execute(reauthorInput, makeActionCtx({ em: unreadable.em, services: unreadableDeps.services })))).toMatchObject({
      status: 503,
      body: { code: 'cart_read_unavailable' },
    })

    resolveSettingsMock.mockResolvedValue({ ...settings('rep'), maxProposalLines: 0 })
    const tooMany = seeded()
    const tooManyDeps = makeServices()
    await expect(reauthorProposalCommand.execute(reauthorInput, makeActionCtx({ em: tooMany.em, services: tooManyDeps.services }))).rejects.toBeInstanceOf(z.ZodError)

    for (const store of [purged, unreadable, tooMany]) expect(oldRow(store).status).toBe('published')
    for (const deps of [purgedDeps, unreadableDeps, tooManyDeps]) expect(deps.calls).toEqual([])
  })

  it('continues when the old cart is already abandoned and refuses when another ending won', async () => {
    const resumed = seeded()
    await reauthorProposalCommand.execute(
      reauthorInput,
      makeActionCtx({ em: resumed.em, services: makeServices({ reject: (rejectInput) => ({ proposalCartId: rejectInput.proposalCartId, status: 'abandoned', alreadyResolved: true }) }).services }),
    )
    expect(oldRow(resumed).status).toBe('superseded')

    const merged = seeded()
    const mergedDeps = makeServices({ reject: (rejectInput) => ({ proposalCartId: rejectInput.proposalCartId, status: 'merged', alreadyResolved: true }) })
    const error = await rejection(reauthorProposalCommand.execute(reauthorInput, makeActionCtx({ em: merged.em, services: mergedDeps.services })))
    expect(error).toMatchObject({ status: 409, body: { code: 'proposal_already_resolved', status: 'merged' } })
    expect(mergedDeps.creates()).toEqual([])
    expect(oldRow(merged).status).toBe('published')
  })

  it('withdraws the rejected old row once when authoring fails after the reject', async () => {
    const store = seeded()
    const deps = makeServices({
      create: () => {
        throw new CrudHttpError(422, { error: '[internal] proposal_empty', code: 'proposal_empty', rejectedLines: [{ productId: PRODUCT_ID, variantId: null, reason: 'product_unavailable' }] })
      },
    })

    const error = await rejection(reauthorProposalCommand.execute(reauthorInput, makeActionCtx({ em: store.em, services: deps.services })))

    expect(error).toMatchObject({ status: 422, body: { code: 'proposal_empty' } })
    expect(oldRow(store)).toMatchObject({ status: 'withdrawn' })
    expect(store.rows(AssistedSellingThread)[0].liveProposalCount).toBe(0)
  })

  it('discards its own successor and answers 409 when it loses the link compare-and-swap', async () => {
    const store = seeded()
    const deps = makeServices()
    store.beforeNextNativeUpdate(() => Object.assign(oldRow(store), { status: 'superseded', supersededByProposalId: 'c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3' }))

    const error = await rejection(reauthorProposalCommand.execute(reauthorInput, makeActionCtx({ em: store.em, services: deps.services })))

    expect(error).toMatchObject({ status: 409, body: { code: 'proposal_already_superseded' } })
    expect(deps.rejects().map((call) => call.input.proposalCartId)).toEqual([OLD_CART, NEW_CART_ID])
    expect(successors(store)).toEqual([expect.objectContaining({ status: 'withdrawn' })])
    expect(oldRow(store).supersededByProposalId).toBe('c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3')
    expect(store.rows(AssistedSellingThread)[0].liveProposalCount).toBe(1)
    expect(mockEmit.mock.calls.map((call) => call[0])).not.toContain('assisted_selling.proposal.superseded')
    expect(mockEmit.mock.calls.filter((call) => call[0] === 'assisted_selling.proposal.withdrawn').map((call) => (call[1] as { proposalId: string }).proposalId)).toEqual([
      successors(store)[0].id,
    ])
  })

  it('withdraws an unlinked successor and reconciles its count when cart rejection and telemetry both fail', async () => {
    const store = seeded()
    const deps = makeServices({
      reject: (request) => {
        if (request.proposalCartId === NEW_CART_ID) throw new Error('cart down')
        return { proposalCartId: request.proposalCartId, status: 'abandoned', alreadyResolved: false }
      },
    })
    store.beforeNextNativeUpdate(() => Object.assign(oldRow(store), { status: 'superseded', supersededByProposalId: 'c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3' }))
    mockReportError.mockImplementation(() => { throw new Error('telemetry sink down') })

    const error = await rejection(reauthorProposalCommand.execute(reauthorInput, makeActionCtx({ em: store.em, services: deps.services })))

    expect(error).toMatchObject({ status: 409, body: { code: 'proposal_already_superseded' } })
    expect(successors(store)).toEqual([expect.objectContaining({ status: 'withdrawn' })])
    expect(store.rows(AssistedSellingThread)[0].liveProposalCount).toBe(1)
    expect(mockEmit.mock.calls.filter((call) => call[0] === 'assisted_selling.proposal.withdrawn').map((call) => (call[1] as { proposalId: string }).proposalId)).toEqual([
      successors(store)[0].id,
    ])
    expect(mockReportError).toHaveBeenCalledWith(expect.anything(), { module: 'assisted_selling', code: 'assisted_selling.proposal_cart_compensation_failed' })
  })

  it('discards its successor and rethrows when the link itself fails', async () => {
    const store = seeded()
    const deps = makeServices()
    const failure = new Error('connection lost')
    store.failNextNativeUpdate(failure)

    const error = await reauthorProposalCommand.execute(reauthorInput, makeActionCtx({ em: store.em, services: deps.services })).catch((err: unknown) => err)

    expect(error).toBe(failure)
    expect(successors(store)).toEqual([expect.objectContaining({ status: 'withdrawn' })])
    expect(oldRow(store)).toMatchObject({ status: 'withdrawn', supersededByProposalId: null })
    expect(store.rows(AssistedSellingThread)[0].liveProposalCount).toBe(0)
    const withdrawn = mockEmit.mock.calls.filter((call) => call[0] === 'assisted_selling.proposal.withdrawn').map((call) => (call[1] as { proposalId: string }).proposalId)
    expect(withdrawn.sort()).toEqual([OLD_ID, successors(store)[0].id].sort())
  })

  it('keeps its successor when a same-key request linked that very successor first', async () => {
    const store = seeded()
    const deps = makeServices()
    store.beforeNextNativeUpdate(() => {
      const [successor] = successors(store)
      Object.assign(oldRow(store), { status: 'superseded', supersededByProposalId: successor.id })
      store.rows(AssistedSellingThread)[0].liveProposalCount = Number(store.rows(AssistedSellingThread)[0].liveProposalCount) - 1
    })

    const result = await reauthorProposalCommand.execute(reauthorInput, makeActionCtx({ em: store.em, services: deps.services }))

    expect(result).toMatchObject({ replayed: false, proposalCartId: NEW_CART_ID })
    expect(successors(store)).toEqual([expect.objectContaining({ id: result.proposalId, status: 'published' })])
    expect(oldRow(store)).toMatchObject({ status: 'superseded', supersededByProposalId: result.proposalId })
    expect(deps.rejects().map((call) => call.input.proposalCartId)).toEqual([OLD_CART])
    expect(store.rows(AssistedSellingThread)[0].liveProposalCount).toBe(1)
    expect(mockEmit.mock.calls.map((call) => call[0])).not.toContain('assisted_selling.proposal.withdrawn')
  })

  it('answers 409 to a replay whose successor was discarded and never links it', async () => {
    const successorId = 'd4d4d4d4-d4d4-4d4d-8d4d-d4d4d4d4d4d4'
    const store = seeded({
      proposals: [proposal(successorId, THREAD_ID, { status: 'withdrawn', idempotencyKey: reauthorInput.idempotencyKey, requestDigest: reauthorDigest, responseSnapshot: { proposalId: successorId } })],
    })
    const deps = makeServices()

    const error = await rejection(reauthorProposalCommand.execute(reauthorInput, makeActionCtx({ em: store.em, services: deps.services })))

    expect(error).toMatchObject({ status: 409, body: { code: 'proposal_already_superseded' } })
    expect(oldRow(store)).toMatchObject({ status: 'published', supersededByProposalId: null })
    expect(store.rows(AssistedSellingThread)[0].liveProposalCount).toBe(1)
    expect(deps.calls).toEqual([])
  })

  it('answers 409 to a replay when the old row points at another successor', async () => {
    const successorId = 'd4d4d4d4-d4d4-4d4d-8d4d-d4d4d4d4d4d4'
    const store = seeded({
      old: { status: 'superseded', supersededByProposalId: 'c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3' },
      proposals: [proposal(successorId, THREAD_ID, { status: 'withdrawn', idempotencyKey: reauthorInput.idempotencyKey, requestDigest: reauthorDigest, responseSnapshot: { proposalId: successorId } })],
    })

    const error = await rejection(reauthorProposalCommand.execute(reauthorInput, makeActionCtx({ em: store.em, services: makeServices().services })))

    expect(error).toMatchObject({ status: 409, body: { code: 'proposal_already_superseded' } })
  })

  it('answers a replay with the stored snapshot, completing a missing link', async () => {
    const successorId = 'd4d4d4d4-d4d4-4d4d-8d4d-d4d4d4d4d4d4'
    const snapshot = { proposalId: successorId, proposalCartId: 'successor-cart', messageId: 'successor-message', expiresAt: EXPIRES_AT, rejectedLines: [] }
    const store = seeded({
      proposals: [proposal(successorId, THREAD_ID, { status: 'published', idempotencyKey: reauthorInput.idempotencyKey, requestDigest: reauthorDigest, responseSnapshot: snapshot })],
      thread: { liveProposalCount: 2 },
    })
    const deps = makeServices({ reject: (rejectInput) => ({ proposalCartId: rejectInput.proposalCartId, status: 'abandoned', alreadyResolved: true }) })

    const result = await reauthorProposalCommand.execute(reauthorInput, makeActionCtx({ em: store.em, services: deps.services }))

    expect(result).toEqual({ ...snapshot, replayed: true, previousProposalId: OLD_ID, organizationId: ORG_A })
    expect(oldRow(store)).toMatchObject({ status: 'superseded', supersededByProposalId: successorId })
    expect(store.rows(AssistedSellingThread)[0].liveProposalCount).toBe(1)
    expect(deps.creates()).toEqual([])
  })

  it('never links an accepted old row on replay, and answers a key reused with another body with 409', async () => {
    const successorId = 'd4d4d4d4-d4d4-4d4d-8d4d-d4d4d4d4d4d4'
    const successor = proposal(successorId, THREAD_ID, { status: 'published', idempotencyKey: reauthorInput.idempotencyKey, requestDigest: reauthorDigest, responseSnapshot: { proposalId: successorId } })
    const accepted = seeded({ old: { status: 'accepted' }, proposals: [successor] })
    const result = await reauthorProposalCommand.execute(reauthorInput, makeActionCtx({ em: accepted.em, services: makeServices().services }))
    expect(result.replayed).toBe(true)
    expect(oldRow(accepted)).toMatchObject({ status: 'accepted', supersededByProposalId: null })

    const mismatch = seeded({ proposals: [{ ...successor, requestDigest: 'other' }] })
    const error = await rejection(reauthorProposalCommand.execute(reauthorInput, makeActionCtx({ em: mismatch.em, services: makeServices().services })))
    expect(error).toMatchObject({ status: 409, body: { code: 'idempotency_key_mismatch' } })
  })

  it('checks the features in the proposal organization after the lookup', async () => {
    const store = seeded()
    const rbac = makeRbac(['assisted_selling.*'])
    const error = await rejection(reauthorProposalCommand.execute(reauthorInput, makeActionCtx({ em: store.em, rbac, services: makeServices().services })))
    expect(error.status).toBe(403)
    expect(rbac.userHasAllFeatures).toHaveBeenCalledWith(REP_ID, ['assisted_selling.proposals.author', 'cart.proposals.author'], { tenantId: TENANT_A, organizationId: ORG_A })
  })
})

describe('reauthorProposalForMergeRetarget', () => {
  const OLD_ID = 'e5e5e5e5-e5e5-4e5e-8e5e-e5e5e5e5e5e5'
  const MERGED_CART = 'f6f6f6f6-f6f6-4f6f-8f6f-f6f6f6f6f6f6'
  const AUTHOR_ID = '66666666-6666-4666-8666-666666666666'

  function setup(threadExtra: Record<string, unknown> = {}) {
    const store = createActionStore({
      threads: [thread(THREAD_ID, { liveProposalCount: 1, ...threadExtra })],
      participants: [participant('12121212-1212-4121-8121-121212121212', THREAD_ID, { actorType: 'rep', actorId: AUTHOR_ID })],
      proposals: [proposal(OLD_ID, THREAD_ID, { status: 'published', rejectionReason: null, supersededByProposalId: null })],
    })
    const deps = makeServices({
      basket: { id: MERGED_CART, tenantId: TENANT_A, organizationId: ORG_A, storeId: STORE, kind: 'basket', status: 'active', customerId: 'person-merged', customerUserId: CUSTOMER_USER_ID },
    })
    const rows = () => store.rows(AssistedSellingProposal)
    return { store, deps, rows, ctx: makeActionCtx({ em: store.em, services: deps.services }) }
  }

  async function run(ctx: CommandRuntimeContext, store: ReturnType<typeof createActionStore>) {
    const oldProposal = store.rows(AssistedSellingProposal)[0] as unknown as AssistedSellingProposal
    const threadRow = store.rows(AssistedSellingThread)[0] as unknown as AssistedSellingThread
    return reauthorProposalForMergeRetarget({
      ctx,
      oldProposal: { ...oldProposal } as AssistedSellingProposal,
      thread: { ...threadRow } as AssistedSellingThread,
      lines,
      targetCartId: MERGED_CART,
      targetBuyer: { customerId: 'person-merged', customerUserId: CUSTOMER_USER_ID },
      idempotencyKey: `merge:${OLD_ID}`,
    })
  }

  it('rejects the old cart first, then authors on the merged basket as the original author, on a closed thread too', async () => {
    const { store, deps, rows, ctx } = setup({ status: 'closed' })

    const result = await run(ctx, store)

    expect(deps.calls.map((call) => call.id)).toEqual(['cart.proposal.reject', 'cart.proposal.create'])
    expect(deps.creates()[0].input).toMatchObject({ targetCartId: MERGED_CART })
    expect((deps.storeContextService as { resolveForBuyer: jest.Mock }).resolveForBuyer).toHaveBeenCalledWith({
      tenantId: TENANT_A,
      organizationId: ORG_A,
      storeId: STORE,
      customerUserId: CUSTOMER_USER_ID,
    })
    expect(result).toMatchObject({ linked: true, replayed: false })
    const successor = rows().find((row) => row.id === result.proposalId)
    expect(successor).toMatchObject({ authoredByActorId: AUTHOR_ID, targetCartId: MERGED_CART, requestDigest: computeAssistedSellingRequestDigest({ reauthorOnMergeOf: OLD_ID, targetCartId: MERGED_CART }) })
    expect(rows().find((row) => row.id === OLD_ID)).toMatchObject({ status: 'superseded', supersededByProposalId: result.proposalId })
    expect(store.rows(AssistedSellingMessage)[0]).toMatchObject({ body: '', participantId: '12121212-1212-4121-8121-121212121212' })
    expect(mockEmit.mock.calls.map((call) => call[0])).not.toContain('assisted_selling.participant.joined')
  })

  it('refuses an accepted old proposal before any cart call', async () => {
    const { store, deps, rows, ctx } = setup()
    Object.assign(rows()[0], { status: 'accepted' })

    const error = await run(ctx, store).catch((err: unknown) => err)

    expect(error).toMatchObject({ status: 409, body: { code: 'proposal_already_accepted' } })
    expect(deps.calls).toEqual([])
  })

  it('discards only its own successor and does not throw when it loses the compare-and-swap', async () => {
    const { store, deps, rows, ctx } = setup()
    store.beforeNextNativeUpdate(() => Object.assign(rows()[0], { status: 'superseded', supersededByProposalId: 'c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3' }))

    const result = await run(ctx, store)

    expect(result.linked).toBe(false)
    expect(deps.rejects().map((call) => call.input.proposalCartId)).toEqual([`${OLD_ID.slice(0, 35)}d`, NEW_CART_ID])
    expect(rows().find((row) => row.id === result.proposalId)).toMatchObject({ status: 'withdrawn' })
    expect(rows().find((row) => row.id === OLD_ID)).toMatchObject({ supersededByProposalId: 'c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3' })
    expect(store.rows(AssistedSellingThread)[0].liveProposalCount).toBe(1)
  })
})
