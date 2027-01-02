/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { CheckoutLink, CheckoutTransaction } from '../../data/entities'

const ORG_ID = '123e4567-e89b-12d3-a456-426614174000'
const OTHER_ORG_ID = '123e4567-e89b-12d3-a456-426614174099'
const TENANT_ID = '123e4567-e89b-12d3-a456-426614174001'
const LINK_ID = '123e4567-e89b-12d3-a456-426614174010'
const CURRENT_VERSION = '2026-06-01T10:00:00.000Z'
const STALE_VERSION = '2026-06-01T09:00:00.000Z'

const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn((...args: unknown[]) => mockFindOneWithDecryption(...args)),
  findWithDecryption: jest.fn((...args: unknown[]) => mockFindWithDecryption(...args)),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    translate: (_key: string, fallback: string) => fallback,
  }),
}))

jest.mock('../../events', () => ({
  emitCheckoutEvent: jest.fn(async () => undefined),
}))

import '../links'

type MockLink = {
  id: string
  organizationId: string
  tenantId: string
  name: string
  slug: string
  status: 'active' | 'draft' | 'inactive'
  pricingMode: 'fixed'
  activeReservationCount: number
  completionCount: number
  isLocked: boolean
  updatedAt: Date
  deletedAt: null
}

function makeLink(overrides: Partial<MockLink> = {}): MockLink {
  return {
    id: LINK_ID,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    name: 'Pay link',
    slug: 'pay-link',
    status: 'active',
    pricingMode: 'fixed',
    activeReservationCount: 2,
    completionCount: 0,
    isLocked: true,
    updatedAt: new Date(CURRENT_VERSION),
    deletedAt: null,
    ...overrides,
  }
}

function makeHarness(options: {
  link?: MockLink | null
  refreshedLink?: MockLink | null
  unpaidReservations?: Array<Record<string, unknown>>
  remainingActiveCount?: number
  auth?: { orgId?: string | null; tenantId?: string | null } | null
  headerVersion?: string | null
  gatewayService?: {
    getPaymentStatus?: jest.Mock
    findTransaction?: jest.Mock
    cancelPayment?: jest.Mock
  } | null
} = {}) {
  const link = options.link === undefined ? makeLink() : options.link
  const refreshedLink = options.refreshedLink === undefined
    ? (link ? { ...link, activeReservationCount: options.remainingActiveCount ?? 0, isLocked: (options.remainingActiveCount ?? 0) > 0 } : null)
    : options.refreshedLink

  mockFindOneWithDecryption.mockReset()
  mockFindWithDecryption.mockReset()
  mockFindOneWithDecryption
    .mockResolvedValueOnce(link)
    .mockResolvedValueOnce(refreshedLink)
  mockFindWithDecryption.mockResolvedValueOnce(options.unpaidReservations ?? [])

  const execute = jest.fn(async (_sql: string, _params: string[]) => [])
  const em = {
    transactional: jest.fn(async (work: (tx: { execute: typeof execute }) => Promise<void>) => work({ execute })),
    count: jest.fn(async () => options.remainingActiveCount ?? 0),
    execute,
  }
  const commandBus = {
    execute: jest.fn(async () => ({ result: { ok: true } })),
  }
  const gatewayService = options.gatewayService === undefined
    ? {
        getPaymentStatus: jest.fn(async () => ({ status: 'pending' })),
        findTransaction: jest.fn(async () => null),
        cancelPayment: jest.fn(async () => ({ status: 'cancelled' })),
      }
    : options.gatewayService

  const headers = new Headers()
  if (options.headerVersion) {
    headers.set(OPTIMISTIC_LOCK_HEADER_NAME, options.headerVersion)
  }
  const request = new Request(`http://localhost/api/checkout/links/${LINK_ID}/release-reservations`, {
    method: 'POST',
    headers,
  })

  const ctx: CommandRuntimeContext = {
    container: {
      resolve: (token: string) => {
        if (token === 'em') return em
        if (token === 'commandBus') return commandBus
        if (token === 'paymentGatewayService') {
          if (!gatewayService) throw new Error('not registered')
          return gatewayService
        }
        if (token === 'commandOptimisticLockGuardService') throw new Error('not registered')
        return null
      },
    } as unknown as CommandRuntimeContext['container'],
    auth: (options.auth === undefined ? { orgId: ORG_ID, tenantId: TENANT_ID } : options.auth) as CommandRuntimeContext['auth'],
    organizationScope: null,
    selectedOrganizationId: ORG_ID,
    organizationIds: [ORG_ID],
    request,
  }

  return { em, commandBus, gatewayService, ctx }
}

async function runRelease(input: Record<string, unknown>, ctx: CommandRuntimeContext) {
  const handler = commandRegistry.get('checkout.link.releaseReservations')
  if (!handler) throw new Error('checkout.link.releaseReservations not registered')
  return handler.execute(input, ctx)
}

describe('checkout.link.releaseReservations command (#10697)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.OM_OPTIMISTIC_LOCK
  })

  it('expires unpaid pending reservations, cancels unpaid gateway sessions best-effort, and unlocks a link with zero active/completed payments', async () => {
    const unpaidReservations = [
      { id: 'txn-pending-no-gw', linkId: LINK_ID, status: 'pending', gatewayTransactionId: null, paymentStatus: null, organizationId: ORG_ID, tenantId: TENANT_ID },
      { id: 'txn-submit-unpaid', linkId: LINK_ID, status: 'processing', gatewayTransactionId: 'gw-1', paymentStatus: 'pending', organizationId: ORG_ID, tenantId: TENANT_ID },
    ]
    const { em, commandBus, gatewayService, ctx } = makeHarness({
      unpaidReservations,
      remainingActiveCount: 0,
    })

    const result = await runRelease({ id: LINK_ID }, ctx)

    expect(result).toEqual({
      ok: true,
      releasedCount: 2,
      activeReservationCount: 0,
      isLocked: false,
    })

    // Query strictly scopes unpaid reservations to link + tenant + org and never targets completed transactions
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      em,
      CheckoutTransaction,
      expect.objectContaining({
        linkId: LINK_ID,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        $or: [
          { status: 'pending' },
          { status: 'processing', gatewayTransactionId: null },
          { status: 'processing', paymentStatus: 'pending' },
        ],
      }),
      { orderBy: { createdAt: 'ASC', id: 'ASC' }, limit: 500 },
      { organizationId: ORG_ID, tenantId: TENANT_ID },
    )

    expect(gatewayService?.cancelPayment).toHaveBeenCalledWith(
      'gw-1',
      'Checkout reservation released by staff',
      { organizationId: ORG_ID, tenantId: TENANT_ID },
      'checkout-release-txn-submit-unpaid',
    )
    expect(commandBus.execute).toHaveBeenCalledTimes(2)
    expect(commandBus.execute).toHaveBeenNthCalledWith(1, 'checkout.transaction.updateStatus', expect.objectContaining({
      input: {
        id: 'txn-pending-no-gw',
        status: 'expired',
        paymentStatus: 'expired',
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
      },
    }))
    expect(commandBus.execute).toHaveBeenNthCalledWith(2, 'checkout.transaction.updateStatus', expect.objectContaining({
      input: {
        id: 'txn-submit-unpaid',
        status: 'expired',
        paymentStatus: 'expired',
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
      },
    }))

    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(em.execute).toHaveBeenNthCalledWith(
      1,
      expect.stringMatching(/SELECT id FROM checkout_links[\s\S]*FOR UPDATE/),
      [LINK_ID, ORG_ID, TENANT_ID],
    )
    expect(em.execute).toHaveBeenNthCalledWith(
      2,
      expect.stringMatching(/active_reservation_count = \(\s*SELECT count\(\*\)/),
      [LINK_ID, ORG_ID, TENANT_ID],
    )
    const [unlockSql] = em.execute.mock.calls[1]
    expect(unlockSql).toMatch(/link_slot_attempt IS NOT NULL/)
    expect(unlockSql).toMatch(/is_locked = EXISTS/)
    expect(unlockSql).toMatch(/NOT EXISTS/)
    expect(unlockSql).toMatch(/status IN \('pending', 'processing'\)/)
  })

  it('fails closed and skips expiring gateway-backed reservations when gateway verification fails, is unavailable, or does not confirm cancellation', async () => {
    const gatewayService = {
      getPaymentStatus: jest.fn(async () => { throw new Error('gateway timeout') }),
      findTransaction: jest.fn(async () => null),
      cancelPayment: jest.fn(async () => ({ status: 'cancelled' })),
    }
    const { commandBus, ctx } = makeHarness({
      link: makeLink({ activeReservationCount: 1, isLocked: true }),
      refreshedLink: makeLink({ activeReservationCount: 1, isLocked: true }),
      unpaidReservations: [
        { id: 'txn-gw-down', linkId: LINK_ID, status: 'processing', gatewayTransactionId: 'gw-down', paymentStatus: 'pending', organizationId: ORG_ID, tenantId: TENANT_ID },
      ],
      remainingActiveCount: 1,
      gatewayService,
    })

    const result = await runRelease({ id: LINK_ID }, ctx)

    expect(result).toEqual({
      ok: true,
      releasedCount: 0,
      activeReservationCount: 1,
      isLocked: true,
    })
    expect(commandBus.execute).not.toHaveBeenCalled()

    // Non-cancelled cancellation status (e.g. pending) must also fail closed
    const pendingCancelGateway = {
      getPaymentStatus: jest.fn(async () => ({ status: 'pending' })),
      findTransaction: jest.fn(async () => null),
      cancelPayment: jest.fn(async () => ({ status: 'pending' })),
    }
    const pendingCancelHarness = makeHarness({
      link: makeLink({ activeReservationCount: 1, isLocked: true }),
      refreshedLink: makeLink({ activeReservationCount: 1, isLocked: true }),
      unpaidReservations: [
        { id: 'txn-pending-cancel', linkId: LINK_ID, status: 'processing', gatewayTransactionId: 'gw-pending', paymentStatus: 'pending', organizationId: ORG_ID, tenantId: TENANT_ID },
      ],
      remainingActiveCount: 1,
      gatewayService: pendingCancelGateway,
    })
    const pendingCancelResult = await runRelease({ id: LINK_ID }, pendingCancelHarness.ctx)
    expect(pendingCancelResult).toEqual({ ok: true, releasedCount: 0, activeReservationCount: 1, isLocked: true })
    expect(pendingCancelHarness.commandBus.execute).not.toHaveBeenCalled()

    // Authorized gateway status must complete (never cancel/void an authorized payment)
    const authGateway = {
      getPaymentStatus: jest.fn(async () => ({ status: 'authorized' })),
      findTransaction: jest.fn(async () => null),
      cancelPayment: jest.fn(),
    }
    const authHarness = makeHarness({
      link: makeLink({ activeReservationCount: 1, isLocked: true }),
      refreshedLink: makeLink({ activeReservationCount: 0, completionCount: 1, isLocked: false }),
      unpaidReservations: [
        { id: 'txn-auth', linkId: LINK_ID, status: 'processing', gatewayTransactionId: 'gw-auth', paymentStatus: 'pending', organizationId: ORG_ID, tenantId: TENANT_ID },
      ],
      remainingActiveCount: 0,
      gatewayService: authGateway,
    })
    const authResult = await runRelease({ id: LINK_ID }, authHarness.ctx)
    expect(authResult).toEqual({ ok: true, releasedCount: 0, activeReservationCount: 0, isLocked: false })
    expect(authGateway.cancelPayment).not.toHaveBeenCalled()
    expect(authHarness.commandBus.execute).toHaveBeenCalledWith('checkout.transaction.updateStatus', expect.objectContaining({
      input: expect.objectContaining({
        id: 'txn-auth',
        status: 'completed',
        paymentStatus: 'authorized',
      }),
    }))

    // Missing paymentGatewayService must also fail closed for gateway-backed rows
    const missingGatewayHarness = makeHarness({
      link: makeLink({ activeReservationCount: 1, isLocked: true }),
      refreshedLink: makeLink({ activeReservationCount: 1, isLocked: true }),
      unpaidReservations: [
        { id: 'txn-no-gw', linkId: LINK_ID, status: 'processing', gatewayTransactionId: 'gw-missing', paymentStatus: 'pending', organizationId: ORG_ID, tenantId: TENANT_ID },
      ],
      remainingActiveCount: 1,
      gatewayService: null,
    })
    const missingResult = await runRelease({ id: LINK_ID }, missingGatewayHarness.ctx)
    expect(missingResult).toEqual({ ok: true, releasedCount: 0, activeReservationCount: 1, isLocked: true })
    expect(missingGatewayHarness.commandBus.execute).not.toHaveBeenCalled()
  })

  it('completes instead of expiring a transaction if gateway confirms capture, and leaves completed transactions intact', async () => {
    const gatewayService = {
      getPaymentStatus: jest.fn(async () => ({ status: 'captured' })),
      findTransaction: jest.fn(async () => null),
      cancelPayment: jest.fn(),
    }
    const { commandBus, ctx } = makeHarness({
      link: makeLink({ activeReservationCount: 1, completionCount: 2, isLocked: true }),
      refreshedLink: makeLink({ activeReservationCount: 0, completionCount: 3, isLocked: false }),
      unpaidReservations: [
        { id: 'txn-actually-paid', linkId: LINK_ID, status: 'processing', gatewayTransactionId: 'gw-paid', paymentStatus: 'pending', organizationId: ORG_ID, tenantId: TENANT_ID },
      ],
      remainingActiveCount: 0,
      gatewayService,
    })

    const result = await runRelease({ id: LINK_ID }, ctx)

    expect(result).toMatchObject({ ok: true, releasedCount: 0, activeReservationCount: 0, isLocked: false })
    expect(gatewayService.cancelPayment).not.toHaveBeenCalled()
    expect(commandBus.execute).toHaveBeenCalledWith('checkout.transaction.updateStatus', expect.objectContaining({
      input: expect.objectContaining({
        id: 'txn-actually-paid',
        status: 'completed',
        paymentStatus: 'captured',
      }),
    }))
  })

  it('keeps the link locked when an active processing transaction still remains', async () => {
    const { em, ctx } = makeHarness({
      link: makeLink({ activeReservationCount: 2, completionCount: 0, isLocked: true }),
      refreshedLink: makeLink({ activeReservationCount: 1, completionCount: 0, isLocked: true }),
      unpaidReservations: [
        { id: 'txn-unpaid-1', linkId: LINK_ID, status: 'pending', gatewayTransactionId: null, paymentStatus: null, organizationId: ORG_ID, tenantId: TENANT_ID },
      ],
      remainingActiveCount: 1,
    })

    const result = await runRelease({ id: LINK_ID }, ctx)

    expect(result).toEqual({
      ok: true,
      releasedCount: 1,
      activeReservationCount: 1,
      isLocked: true,
    })
    expect(em.execute).not.toHaveBeenCalled()
  })

  it('enforces auth and tenant/organization scope', async () => {
    const unauthHarness = makeHarness({ auth: null })
    await expect(runRelease({ id: LINK_ID }, unauthHarness.ctx)).rejects.toMatchObject({ status: 401 })

    const crossOrgHarness = makeHarness({
      link: null,
      auth: { orgId: OTHER_ORG_ID, tenantId: TENANT_ID },
    })
    await expect(runRelease({ id: LINK_ID }, crossOrgHarness.ctx)).rejects.toMatchObject({ status: 404 })
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      crossOrgHarness.em,
      CheckoutLink,
      expect.objectContaining({
        id: LINK_ID,
        organizationId: OTHER_ORG_ID,
        tenantId: TENANT_ID,
        deletedAt: null,
      }),
      undefined,
      { organizationId: OTHER_ORG_ID, tenantId: TENANT_ID },
    )
    expect(crossOrgHarness.commandBus.execute).not.toHaveBeenCalled()
  })

  it('rejects a stale optimistic lock version with 409', async () => {
    const { commandBus, ctx } = makeHarness({ headerVersion: STALE_VERSION })

    await expect(runRelease({ id: LINK_ID }, ctx)).rejects.toMatchObject({
      status: 409,
      body: expect.objectContaining({ code: 'optimistic_lock_conflict' }),
    })
    expect(commandBus.execute).not.toHaveBeenCalled()
  })
})
