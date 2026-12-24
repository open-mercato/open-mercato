/** @jest-environment node */

// P3 audit coverage for #3386: confirms that both findWithDecryption calls in
// the discovery route sort on non-encrypted columns (SalesChannel.name,
// CatalogPriceKind.title), so the #3278 two-phase encrypted-sort path is not
// needed here.

const tenantId = '11111111-1111-4111-8111-111111111111'
const homeOrgId = '22222222-2222-4222-8222-222222222222'
const authorizedOrgId = '33333333-3333-4333-8333-333333333333'

type FindWithDecryptionArgs = [unknown, unknown, unknown, Record<string, unknown>, unknown]
const findWithDecryptionMock = jest.fn<Promise<unknown[]>, FindWithDecryptionArgs>(async () => [])
const resolveAuthorizedOrganizationIdMock = jest.fn<Promise<string | null>, [unknown]>(async () => homeOrgId)
const resolveCredentialsMock = jest.fn<Promise<unknown>, [string, unknown]>(async () => null)

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...(args as FindWithDecryptionArgs)),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ tenantId, orgId: homeOrgId, sub: 'user-1' }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: (input: unknown) => resolveAuthorizedOrganizationIdMock(input),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (token: string) => {
      if (token === 'em') return { getMetadata: () => ({ has: () => true }) }
      if (token === 'integrationCredentialsService') {
        return {
          resolve: (integrationId: string, scope: unknown) => resolveCredentialsMock(integrationId, scope),
        }
      }
      return undefined
    },
  }),
}))

import { GET } from '../api/discovery/route'
import { SalesChannel } from '@open-mercato/core/modules/sales/data/entities'
import { CatalogPriceKind } from '@open-mercato/core/modules/catalog/data/entities'
import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'

beforeEach(() => {
  findWithDecryptionMock.mockClear()
  findWithDecryptionMock.mockResolvedValue([])
  resolveAuthorizedOrganizationIdMock.mockReset()
  resolveAuthorizedOrganizationIdMock.mockResolvedValue(homeOrgId)
  resolveCredentialsMock.mockClear()
  resolveCredentialsMock.mockResolvedValue(null)
})

describe('discovery route — encrypted-sort audit (#3386 P3)', () => {
  it('fetches SalesChannel with orderBy name, which is not an encrypted field', async () => {
    const res = await GET(new Request('http://localhost/api/data-sync/akeneo/discovery'))
    expect(res.status).toBe(200)

    const salesChannelCall = findWithDecryptionMock.mock.calls.find(
      ([, entity]) => entity === SalesChannel,
    )
    expect(salesChannelCall).toBeDefined()
    // arg[3] is the ORM find options (fields + orderBy); arg[2] is the where clause
    expect(salesChannelCall![3]).toMatchObject({ orderBy: { name: 'asc' } })
  })

  it('fetches CatalogPriceKind with orderBy title, which is not an encrypted field', async () => {
    const res = await GET(new Request('http://localhost/api/data-sync/akeneo/discovery'))
    expect(res.status).toBe(200)

    const priceKindCall = findWithDecryptionMock.mock.calls.find(
      ([, entity]) => entity === CatalogPriceKind,
    )
    expect(priceKindCall).toBeDefined()
    // arg[3] is the ORM find options (fields + orderBy); arg[2] is the where clause
    expect(priceKindCall![3]).toMatchObject({ orderBy: { title: 'asc' } })
  })

  it('returns ok:false with empty discovery data when credentials are absent', async () => {
    const res = await GET(new Request('http://localhost/api/data-sync/akeneo/discovery'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.ok).toBe(false)
    expect(body.locales).toEqual([])
    expect(body.channels).toEqual([])
  })

  it('scopes sales channels, price kind decryption, and credentials to the authorized organization rather than auth.orgId', async () => {
    resolveAuthorizedOrganizationIdMock.mockResolvedValueOnce(authorizedOrgId)
    const request = new Request('http://localhost/api/sync_akeneo/discovery')

    const res = await GET(request)
    expect(res.status).toBe(200)
    expect(resolveAuthorizedOrganizationIdMock).toHaveBeenCalledWith(expect.objectContaining({ request }))

    const salesChannelCall = findWithDecryptionMock.mock.calls.find(([, entity]) => entity === SalesChannel)
    expect(salesChannelCall?.[2]).toMatchObject({ organizationId: authorizedOrgId, tenantId })
    expect(salesChannelCall?.[4]).toEqual({ organizationId: authorizedOrgId, tenantId })

    const priceKindCall = findWithDecryptionMock.mock.calls.find(([, entity]) => entity === CatalogPriceKind)
    expect(priceKindCall?.[4]).toEqual({ organizationId: authorizedOrgId, tenantId })

    expect(resolveCredentialsMock).toHaveBeenCalledWith('sync_akeneo', {
      organizationId: authorizedOrgId,
      tenantId,
    })
  })

  it('returns 400 organization_scope_required when no authorized organization resolves', async () => {
    resolveAuthorizedOrganizationIdMock.mockResolvedValueOnce(null)

    const res = await GET(new Request('http://localhost/api/sync_akeneo/discovery'))
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ code: 'organization_scope_required' })
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('propagates 403 and 422 CrudHttpError status, body, and headers from organization scope resolution', async () => {
    resolveAuthorizedOrganizationIdMock.mockRejectedValueOnce(forbidden())
    const denied = await GET(new Request('http://localhost/api/sync_akeneo/discovery'))
    expect(denied.status).toBe(403)

    resolveAuthorizedOrganizationIdMock.mockRejectedValueOnce(
      new CrudHttpError(
        422,
        { error: 'Invalid selection', code: 'organization_selection_invalid' },
        { headers: { 'set-cookie': 'om_selected_org=; Path=/; Max-Age=0; SameSite=Lax' } },
      ),
    )
    const invalid = await GET(new Request('http://localhost/api/sync_akeneo/discovery'))
    expect(invalid.status).toBe(422)
    expect(invalid.headers.get('set-cookie')).toContain('om_selected_org=')
    expect(await invalid.json()).toMatchObject({ code: 'organization_selection_invalid' })
  })
})
