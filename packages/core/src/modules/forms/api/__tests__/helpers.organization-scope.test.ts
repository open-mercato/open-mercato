/** @jest-environment node */

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const HOME_ORG_ID = '22222222-2222-4222-8222-222222222222'
const ALLOWED_ORG_ID = '33333333-3333-4333-8333-333333333333'
const DISTRIBUTION_IN_HOME_ORG = '44444444-4444-4444-8444-444444444441'
const DISTRIBUTION_IN_ALLOWED_ORG = '44444444-4444-4444-8444-444444444442'

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockEmFindOne = jest.fn()
const mockFindWithDecryption = jest.fn()

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return { findOne: mockEmFindOne }
    throw new Error(`Unexpected container resolve: ${token}`)
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScopeForRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { buildFormsRouteContext } from '../helpers'
import { GET } from '../distributions/[distributionId]/invitations/route'

describe('forms route organization scope (#13898)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEmFindOne.mockImplementation(async (_entity: unknown, where: { id: string; organizationId: string }) => {
      if (where.id === DISTRIBUTION_IN_HOME_ORG && where.organizationId === HOME_ORG_ID) {
        return { id: DISTRIBUTION_IN_HOME_ORG, tenantId: TENANT_ID, organizationId: HOME_ORG_ID }
      }
      if (where.id === DISTRIBUTION_IN_ALLOWED_ORG && where.organizationId === ALLOWED_ORG_ID) {
        return { id: DISTRIBUTION_IN_ALLOWED_ORG, tenantId: TENANT_ID, organizationId: ALLOWED_ORG_ID }
      }
      return null
    })
    mockFindWithDecryption.mockResolvedValue([
      {
        id: '55555555-5555-4555-8555-555555555555',
        recipientEmail: 'secret@example.com',
        recipientName: 'Secret Recipient',
        recipientRef: null,
        role: null,
        status: 'sent',
        locale: 'en',
        sentAt: null,
        openedAt: null,
        startedAt: null,
        submittedAt: null,
        expiresAt: null,
        sendCount: 1,
        lastError: null,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    ])
  })

  it('denies a user with home org A and role limited to org B when no organization is selected', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: TENANT_ID, orgId: HOME_ORG_ID })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [ALLOWED_ORG_ID],
      allowedIds: [ALLOWED_ORG_ID],
    })

    const ctxError = await buildFormsRouteContext(
      new Request(`http://localhost/api/forms/distributions/${DISTRIBUTION_IN_HOME_ORG}/invitations`),
    ).catch((err: unknown) => err)
    expect(isCrudHttpError(ctxError)).toBe(true)
    expect((ctxError as { status: number }).status).toBe(403)

    const response = await GET(
      new Request(`http://localhost/api/forms/distributions/${DISTRIBUTION_IN_HOME_ORG}/invitations`),
    )
    expect(response.status).toBe(403)
    expect(mockEmFindOne).not.toHaveBeenCalled()
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('allows org B and 404s org A when the restricted user selects org B or has home org B', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: TENANT_ID, orgId: HOME_ORG_ID })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: ALLOWED_ORG_ID,
      filterIds: [ALLOWED_ORG_ID],
      allowedIds: [ALLOWED_ORG_ID],
    })

    const homeRes = await GET(
      new Request(`http://localhost/api/forms/distributions/${DISTRIBUTION_IN_HOME_ORG}/invitations`),
    )
    expect(homeRes.status).toBe(404)

    const allowedRes = await GET(
      new Request(`http://localhost/api/forms/distributions/${DISTRIBUTION_IN_ALLOWED_ORG}/invitations`),
    )
    expect(allowedRes.status).toBe(200)
    await expect(allowedRes.json()).resolves.toMatchObject({ total: 1 })
  })

  it('preserves home-organization fallback for unrestricted users with no selection', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'admin-1', tenantId: TENANT_ID, orgId: HOME_ORG_ID })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    })

    const response = await GET(
      new Request(`http://localhost/api/forms/distributions/${DISTRIBUTION_IN_HOME_ORG}/invitations`),
    )
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({ total: 1 })
  })
})
