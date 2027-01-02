/** @jest-environment node */
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import { SalesChannel } from '@open-mercato/core/modules/sales/data/entities'
import { registerModules, tryGetModules } from '@open-mercato/shared/lib/modules/registry'
import type { Module } from '@open-mercato/shared/modules/registry'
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
  let previousModules: Module[] | null = null

  beforeEach(() => {
    jest.clearAllMocks()
    previousModules = tryGetModules()
    process.env.ADMIN_EMAIL = 'operator-admin@instance.test'
  })

  afterEach(() => {
    const registryGlobal = globalThis as Record<string, unknown>
    if (previousModules === null) {
      delete registryGlobal.__openMercatoModulesRegistry__
      delete registryGlobal.__openMercatoModulesRegistrySnapshot__
    } else {
      registerModules(previousModules)
    }
    previousModules = null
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

  test('allows a multi-org non-superadmin whose home organization differs from the quote organization when ACL includes the quote org', async () => {
    const loadAcl = jest.fn(async () => ({
      isSuperAdmin: false,
      features: ['sales.quotes.manage'],
      organizations: [OTHER_ORG_ID, ORG_ID],
    }))
    const em = {
      findOne: jest.fn(async (entity: unknown) => (
        entity === User ? { id: SENDER_ID, email: 'multi-org@tenant-a.test', organizationId: OTHER_ORG_ID } : null
      )),
    }
    const container = {
      resolve: (name: string) => (name === 'rbacService' ? { loadAcl } : null),
    }

    const email = await resolveQuoteAcceptanceRecipientEmail({
      em: em as never,
      container,
      quote: makeQuote({ metadata: { sentByUserId: SENDER_ID } }),
    })

    expect(email).toBe('multi-org@tenant-a.test')
  })

  test('allows a same-tenant superadmin with unrestricted organization scope', async () => {
    const loadAcl = jest.fn(async () => ({
      isSuperAdmin: true,
      features: ['*'],
      organizations: null,
    }))
    const em = {
      findOne: jest.fn(async (entity: unknown) => (
        entity === User ? { id: SENDER_ID, email: 'tenant-super@tenant-a.test', organizationId: null } : null
      )),
    }
    const container = {
      resolve: (name: string) => (name === 'rbacService' ? { loadAcl } : null),
    }

    const email = await resolveQuoteAcceptanceRecipientEmail({
      em: em as never,
      container,
      quote: makeQuote({ metadata: { sentByUserId: SENDER_ID } }),
    })

    expect(email).toBe('tenant-super@tenant-a.test')
  })

  test('rejects a user in the quote organization who lacks sales features or has an empty org allowlist', async () => {
    for (const acl of [
      { isSuperAdmin: false, features: ['dashboards.view'], organizations: [ORG_ID] },
      { isSuperAdmin: false, features: ['sales.quotes.manage'], organizations: [] as string[] },
    ]) {
      const loadAcl = jest.fn(async () => acl)
      const em = {
        findOne: jest.fn(async (entity: unknown) => (
          entity === User ? { id: SENDER_ID, email: 'denied@tenant-a.test', organizationId: ORG_ID } : null
        )),
      }
      const container = {
        resolve: (name: string) => (name === 'rbacService' ? { loadAcl } : null),
      }

      const email = await resolveQuoteAcceptanceRecipientEmail({
        em: em as never,
        container,
        quote: makeQuote({ metadata: { sentByUserId: SENDER_ID } }),
      })

      expect(email).toBeNull()
    }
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
        if (entity === User && where.id === OBO_ID) {
          return { id: OBO_ID, email: 'owner@tenant-a.test', organizationId: ORG_ID }
        }
        return null
      }),
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>, options?: Record<string, unknown>) => {
        if (entity === ActionLog) {
          expect(where).toEqual({
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            resourceKind: 'sales.quote',
            resourceId: QUOTE_ID,
            executionState: { $in: ['done', 'redone'] },
            deletedAt: null,
            $or: [{ actionType: 'create' }, { actionType: null }],
          })
          expect(where).not.toHaveProperty('commandId')
          expect(options).toEqual({
            orderBy: { createdAt: 'desc' },
            limit: 20,
            fields: ['id', 'tenantId', 'organizationId', 'commandId', 'actorUserId', 'onBehalfOfUserId'],
          })
          return [
            { commandId: 'iv:ciphertext:tag:v1', actorUserId: SENDER_ID, onBehalfOfUserId: null },
            { commandId: 'sales.quotes.lines.create', actorUserId: SENDER_ID, onBehalfOfUserId: null },
            { commandId: 'sales.quotes.create', actorUserId: CREATOR_ID, onBehalfOfUserId: OBO_ID },
          ]
        }
        return []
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

  test('does not re-check the same user when sentByUserId equals the quote creator', async () => {
    const loadAcl = jest.fn(async () => ({
      isSuperAdmin: false,
      features: ['dashboards.view'],
      organizations: [ORG_ID],
    }))
    const em = {
      findOne: jest.fn(async (entity: unknown) => {
        if (entity === User) return { id: SENDER_ID, email: 'same@tenant-a.test', organizationId: ORG_ID }
        return null
      }),
      find: jest.fn(async (entity: unknown) => {
        if (entity === ActionLog) {
          return [{ commandId: 'sales.quotes.create', actorUserId: SENDER_ID, onBehalfOfUserId: null }]
        }
        return []
      }),
    }
    const container = {
      resolve: (name: string) => (name === 'rbacService' ? { loadAcl } : null),
    }

    const email = await resolveQuoteAcceptanceRecipientEmail({
      em: em as never,
      container,
      quote: makeQuote({ metadata: { sentByUserId: SENDER_ID } }),
    })

    expect(email).toBeNull()
    expect(loadAcl).toHaveBeenCalledTimes(1)
  })

  test('ignores non-create or undecrypted ActionLog rows and falls back to active SalesChannel contactEmail', async () => {
    const em = {
      find: jest.fn(async (entity: unknown) => {
        if (entity === ActionLog) {
          return [
            { commandId: 'iv:ciphertext:tag:v1', actorUserId: CREATOR_ID, onBehalfOfUserId: null },
            { commandId: 'sales.quotes.lines.create', actorUserId: CREATOR_ID, onBehalfOfUserId: null },
          ]
        }
        return []
      }),
      findOne: jest.fn(async (entity: unknown) => {
        if (entity === SalesChannel) return { id: CHANNEL_ID, contactEmail: 'channel-only@tenant-a.test' }
        return null
      }),
    }
    const container = { resolve: () => null }

    const email = await resolveQuoteAcceptanceRecipientEmail({
      em: em as never,
      container,
      quote: makeQuote({ channelId: CHANNEL_ID }),
    })

    expect(email).toBe('channel-only@tenant-a.test')
  })

  test('skips ActionLog query when audit_logs module is disabled and falls back to active SalesChannel contactEmail', async () => {
    registerModules([{ id: 'auth' }, { id: 'sales' }])
    const em = {
      find: jest.fn(async (entity: unknown) => {
        if (entity === ActionLog) {
          throw new Error('ActionLog should not be queried when audit_logs is disabled')
        }
        return []
      }),
      findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === SalesChannel) {
          expect(where).toEqual({
            id: CHANNEL_ID,
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            isActive: true,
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

  test('reports telemetry error when ActionLog lookup throws and still falls back to SalesChannel contactEmail', async () => {
    const actionLogError = new Error('action_logs read timeout')
    const em = {
      find: jest.fn(async (entity: unknown) => {
        if (entity === ActionLog) throw actionLogError
        return []
      }),
      findOne: jest.fn(async (entity: unknown) => {
        if (entity === SalesChannel) return { id: CHANNEL_ID, contactEmail: 'fallback@tenant-a.test' }
        return null
      }),
    }
    const container = { resolve: () => null }

    const email = await resolveQuoteAcceptanceRecipientEmail({
      em: em as never,
      container,
      quote: makeQuote({ channelId: CHANNEL_ID }),
    })

    expect(email).toBe('fallback@tenant-a.test')
    expect(mockReportTelemetryError).toHaveBeenCalledWith(
      actionLogError,
      expect.objectContaining({
        module: 'sales',
        code: 'sales.quote_accept_creator_lookup_failed',
        attributes: { quoteId: QUOTE_ID },
      }),
    )
  })

  test('fails closed and reports telemetry when rbacService is missing or throws on resolution', async () => {
    const em = {
      findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === User && where.id === SENDER_ID) {
          return { id: SENDER_ID, email: 'seller@tenant-a.test', organizationId: ORG_ID }
        }
        return null
      }),
    }

    const missingEmail = await resolveQuoteAcceptanceRecipientEmail({
      em: em as never,
      container: { resolve: () => null },
      quote: makeQuote({ metadata: { sentByUserId: SENDER_ID } }),
    })
    expect(missingEmail).toBeNull()
    expect(mockReportTelemetryError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        module: 'sales',
        code: 'sales.quote_accept_recipient_rbac_unavailable',
        attributes: { quoteId: QUOTE_ID },
      }),
    )

    mockReportTelemetryError.mockClear()
    const resolveError = new Error('DI registration missing')
    const throwingEmail = await resolveQuoteAcceptanceRecipientEmail({
      em: em as never,
      container: {
        resolve: () => {
          throw resolveError
        },
      },
      quote: makeQuote({ metadata: { sentByUserId: SENDER_ID } }),
    })
    expect(throwingEmail).toBeNull()
    expect(mockReportTelemetryError).toHaveBeenCalledWith(
      resolveError,
      expect.objectContaining({
        module: 'sales',
        code: 'sales.quote_accept_recipient_rbac_unavailable',
        attributes: { quoteId: QUOTE_ID },
      }),
    )
  })

  test('fails closed when rbacService.loadAcl throws and reports telemetry error instead of emailing user or ADMIN_EMAIL', async () => {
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
