/** @jest-environment node */
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import { SalesChannel } from '@open-mercato/core/modules/sales/data/entities'
import {
  resolveQuoteAcceptanceRecipientEmail,
  resolveQuoteSenderUserId,
} from '../quoteAcceptanceRecipient'

const mockReportTelemetryError = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
  getTelemetryRuntime: jest.fn(() => ({ reportError: mockReportTelemetryError })),
}))

const TENANT_ID = '00000000-0000-4000-8000-000000000001'
const ORG_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_ORG_ID = '11111111-1111-4111-8111-111111111112'
const QUOTE_ID = '22222222-2222-4222-8222-222222222222'
const CHANNEL_ID = '33333333-3333-4333-8333-333333333333'
const SENDER_ID = '44444444-4444-4444-8444-444444444444'
const CREATOR_ID = '55555555-5555-4555-8555-555555555555'
const OBO_ID = '66666666-6666-4666-8666-666666666666'

function makeQuote(overrides: Record<string, unknown> = {}) {
  return {
    id: QUOTE_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    channelId: null as string | null,
    metadata: null as Record<string, unknown> | null,
    ...overrides,
  }
}

describe('resolveQuoteSenderUserId', () => {
  test('returns trimmed UUID for authenticated human users', () => {
    expect(resolveQuoteSenderUserId({ sub: ` ${SENDER_ID} `, isApiKey: false })).toBe(SENDER_ID)
  })

  test('returns null for API keys, missing auth, or non-UUID subjects', () => {
    expect(resolveQuoteSenderUserId({ sub: SENDER_ID, isApiKey: true })).toBeNull()
    expect(resolveQuoteSenderUserId({ sub: 'user-1', isApiKey: false })).toBeNull()
    expect(resolveQuoteSenderUserId(null)).toBeNull()
  })
})

describe('resolveQuoteAcceptanceRecipientEmail', () => {
  const originalAdminEmail = process.env.ADMIN_EMAIL

  beforeEach(() => {
    jest.clearAllMocks()
    process.env.ADMIN_EMAIL = 'operator-admin@instance.test'
  })

  afterAll(() => {
    if (originalAdminEmail === undefined) delete process.env.ADMIN_EMAIL
    else process.env.ADMIN_EMAIL = originalAdminEmail
  })

  test('prefers the active, authorized sender stored in quote metadata using a single loadAcl lookup', async () => {
    const loadAcl = jest.fn(async () => ({
      isSuperAdmin: false,
      features: ['sales.*'],
      organizations: [ORG_ID],
    }))
    const em = {
      findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === User) {
          expect(where).toEqual({
            id: SENDER_ID,
            tenantId: TENANT_ID,
            kind: 'human',
            isConfirmed: true,
            deletedAt: null,
            anonymizedAt: null,
          })
          return { id: SENDER_ID, email: 'seller@tenant-a.test', organizationId: ORG_ID }
        }
        return null
      }),
    }
    const container = {
      resolve: (name: string) => (name === 'rbacService' ? { loadAcl } : null),
    }

    const email = await resolveQuoteAcceptanceRecipientEmail({
      em: em as never,
      container,
      quote: makeQuote({ metadata: { sentByUserId: SENDER_ID }, channelId: CHANNEL_ID }),
    })

    expect(email).toBe('seller@tenant-a.test')
    expect(loadAcl).toHaveBeenCalledTimes(1)
    expect(loadAcl).toHaveBeenCalledWith(SENDER_ID, { tenantId: TENANT_ID, organizationId: ORG_ID })
  })

  test('rejects a sender whose ACL excludes the quote organization and falls back to quote creator (preferring onBehalfOfUserId)', async () => {
    const loadAcl = jest.fn(async (userId: string) => {
      if (userId === SENDER_ID) {
        return { isSuperAdmin: false, features: ['sales.quotes.manage'], organizations: [OTHER_ORG_ID] }
      }
      if (userId === OBO_ID) {
        return { isSuperAdmin: false, features: ['sales.orders.view'], organizations: [ORG_ID] }
      }
      return { isSuperAdmin: false, features: [], organizations: [] }
    })
    const em = {
      findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === User && where.id === SENDER_ID) {
          return { id: SENDER_ID, email: 'other-org@tenant-a.test', organizationId: OTHER_ORG_ID }
        }
        if (entity === ActionLog) {
          expect(where).toEqual({
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            resourceKind: 'sales.quote',
            resourceId: QUOTE_ID,
            commandId: 'sales.quotes.create',
            executionState: { $in: ['done', 'redone'] },
          })
          return { actorUserId: CREATOR_ID, onBehalfOfUserId: OBO_ID }
        }
        if (entity === User && where.id === OBO_ID) {
          return { id: OBO_ID, email: 'owner@tenant-a.test', organizationId: ORG_ID }
        }
        return null
      }),
    }
    const container = {
      resolve: (name: string) => (name === 'rbacService' ? { loadAcl } : null),
    }

    const email = await resolveQuoteAcceptanceRecipientEmail({
      em: em as never,
      container,
      quote: makeQuote({ metadata: { sentByUserId: SENDER_ID }, channelId: CHANNEL_ID }),
    })

    expect(email).toBe('owner@tenant-a.test')
    expect(loadAcl).toHaveBeenCalledTimes(2)
  })

  test('falls back to tenant/org-scoped SalesChannel contactEmail when no human sender or creator is eligible', async () => {
    const em = {
      findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === SalesChannel) {
          expect(where).toEqual({
            id: CHANNEL_ID,
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            deletedAt: null,
          })
          return { id: CHANNEL_ID, contactEmail: 'sales-desk@tenant-a.test' }
        }
        return null
      }),
    }
    const container = { resolve: () => null }

    const email = await resolveQuoteAcceptanceRecipientEmail({
      em: em as never,
      container,
      quote: makeQuote({ channelId: CHANNEL_ID }),
    })

    expect(email).toBe('sales-desk@tenant-a.test')
  })

  test('fails closed when rbacService throws and reports telemetry error instead of emailing user or ADMIN_EMAIL', async () => {
    const rbacError = new Error('rbac database unavailable')
    const em = {
      findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === User && where.id === SENDER_ID) {
          return { id: SENDER_ID, email: 'seller@tenant-a.test', organizationId: ORG_ID }
        }
        return null
      }),
    }
    const container = {
      resolve: (name: string) => (
        name === 'rbacService'
          ? { loadAcl: jest.fn().mockRejectedValue(rbacError) }
          : null
      ),
    }

    const email = await resolveQuoteAcceptanceRecipientEmail({
      em: em as never,
      container,
      quote: makeQuote({ metadata: { sentByUserId: SENDER_ID } }),
    })

    expect(email).toBeNull()
    expect(mockReportTelemetryError).toHaveBeenCalledWith(
      rbacError,
      expect.objectContaining({
        module: 'sales',
        code: 'sales.quote_accept_recipient_auth_failed',
        attributes: { quoteId: QUOTE_ID },
      }),
    )
  })

  test('without rbacService, rejects a user whose organizationId differs from the quote organization', async () => {
    const em = {
      findOne: jest.fn(async (entity: unknown) => {
        if (entity === User) {
          return { id: SENDER_ID, email: 'other-org@tenant-a.test', organizationId: OTHER_ORG_ID }
        }
        return null
      }),
    }
    const container = { resolve: () => null }

    const email = await resolveQuoteAcceptanceRecipientEmail({
      em: em as never,
      container,
      quote: makeQuote({ metadata: { sentByUserId: SENDER_ID } }),
    })

    expect(email).toBeNull()
  })

  test('returns null and never falls back to ADMIN_EMAIL when no tenant-scoped recipient exists', async () => {
    const em = { findOne: jest.fn(async () => null) }
    const container = { resolve: () => null }

    const email = await resolveQuoteAcceptanceRecipientEmail({
      em: em as never,
      container,
      quote: makeQuote(),
    })

    expect(email).toBeNull()
  })
})
