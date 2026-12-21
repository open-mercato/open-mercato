/** @jest-environment node */
import type { AwilixContainer } from 'awilix'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'

const mockResolveAuthorizedOrganizationIdForRequest = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: (...args: unknown[]) =>
    mockResolveAuthorizedOrganizationIdForRequest(...args),
  resolveOrganizationScopeForRequest: (...args: unknown[]) =>
    mockResolveOrganizationScopeForRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

import { resolveAdminTargetOrganization } from '../adminOrganizationScope'

const HOME_ORG_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_ORG_ID = '22222222-2222-4222-8222-222222222222'
const TENANT_ID = '33333333-3333-4333-8333-333333333333'

const container = {} as AwilixContainer
const baseAuth: NonNullable<AuthContext> = {
  sub: 'user-1',
  tenantId: TENANT_ID,
  orgId: HOME_ORG_ID,
  email: 'admin@example.com',
  roles: ['admin'],
}

describe('resolveAdminTargetOrganization', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('uses resolveAuthorizedOrganizationIdForRequest when requestedOrganizationId is omitted', async () => {
    mockResolveAuthorizedOrganizationIdForRequest.mockResolvedValue(OTHER_ORG_ID)
    const request = new Request('http://localhost/api/customer_accounts/admin/users', { method: 'POST' })

    const result = await resolveAdminTargetOrganization({
      container,
      auth: baseAuth,
      request,
    })

    expect(mockResolveAuthorizedOrganizationIdForRequest).toHaveBeenCalledWith({
      container,
      auth: baseAuth,
      request,
    })
    expect(result).toEqual({ ok: true, organizationId: OTHER_ORG_ID })
  })

  it('returns 400 organizationScopeRequiredResponse when resolveAuthorizedOrganizationIdForRequest returns null', async () => {
    mockResolveAuthorizedOrganizationIdForRequest.mockResolvedValue(null)
    const request = new Request('http://localhost/api/customer_accounts/admin/users', { method: 'POST' })

    const result = await resolveAdminTargetOrganization({
      container,
      auth: baseAuth,
      request,
    })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.response.status).toBe(400)
    }
  })

  it('converts CrudHttpError (422 / 403) from resolveAuthorizedOrganizationIdForRequest into an HTTP response', async () => {
    mockResolveAuthorizedOrganizationIdForRequest.mockRejectedValue(
      new CrudHttpError(422, { error: 'Selection invalid', code: 'organization_selection_invalid' }),
    )
    const request = new Request('http://localhost/api/customer_accounts/admin/users', { method: 'POST' })

    const rejected = await resolveAdminTargetOrganization({
      container,
      auth: baseAuth,
      request,
    })

    expect(rejected.ok).toBe(false)
    if (!rejected.ok) {
      expect(rejected.response.status).toBe(422)
      await expect(rejected.response.json()).resolves.toMatchObject({
        ok: false,
        error: 'Selection invalid',
        code: 'organization_selection_invalid',
      })
    }

    mockResolveAuthorizedOrganizationIdForRequest.mockRejectedValue(
      new CrudHttpError(403, { error: 'Forbidden' }),
    )

    const forbidden = await resolveAdminTargetOrganization({
      container,
      auth: baseAuth,
      request,
    })

    expect(forbidden.ok).toBe(false)
    if (!forbidden.ok) {
      expect(forbidden.response.status).toBe(403)
    }

    mockResolveAuthorizedOrganizationIdForRequest.mockRejectedValue(
      new CrudHttpError(403, { ok: true, error: 'Forbidden' }),
    )

    const guarded = await resolveAdminTargetOrganization({
      container,
      auth: baseAuth,
      request,
    })

    expect(guarded.ok).toBe(false)
    if (!guarded.ok) {
      expect(guarded.response.status).toBe(403)
      await expect(guarded.response.json()).resolves.toMatchObject({
        ok: false,
        error: 'Forbidden',
      })
    }

    const emptyMessageError = new CrudHttpError(403, ['unexpected-array'])
    emptyMessageError.message = ''
    mockResolveAuthorizedOrganizationIdForRequest.mockRejectedValue(emptyMessageError)

    const arrayBody = await resolveAdminTargetOrganization({
      container,
      auth: baseAuth,
      request,
    })

    expect(arrayBody.ok).toBe(false)
    if (!arrayBody.ok) {
      expect(arrayBody.response.status).toBe(403)
      await expect(arrayBody.response.json()).resolves.toEqual({
        ok: false,
        error: 'Insufficient permissions',
      })
    }
  })

  it('keeps the explicit requestedOrganizationId path intact', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: OTHER_ORG_ID,
      selectionRejected: false,
    })
    const request = new Request('http://localhost/api/customer_accounts/admin/users', { method: 'POST' })

    const result = await resolveAdminTargetOrganization({
      container,
      auth: baseAuth,
      request,
      requestedOrganizationId: OTHER_ORG_ID,
    })

    expect(mockResolveAuthorizedOrganizationIdForRequest).not.toHaveBeenCalled()
    expect(mockResolveOrganizationScopeForRequest).toHaveBeenCalledWith({
      container,
      auth: baseAuth,
      request,
      selectedId: OTHER_ORG_ID,
      tenantId: TENANT_ID,
    })
    expect(result).toEqual({ ok: true, organizationId: OTHER_ORG_ID })
  })
})
