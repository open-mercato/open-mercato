/** @jest-environment node */

import { GET, POST } from '../api/custom-fields/route'
import { CustomFieldDef } from '@open-mercato/core/modules/entities/data/entities'
import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'

const tenantId = '11111111-1111-4111-8111-111111111111'
const homeOrgId = '22222222-2222-4222-8222-222222222222'
const authorizedOrgId = '33333333-3333-4333-8333-333333333333'

type FindWithDecryptionArgs = [unknown, unknown, Record<string, unknown>, Record<string, unknown>, Record<string, unknown>]
const findWithDecryptionMock = jest.fn<Promise<unknown[]>, FindWithDecryptionArgs>(async () => [])
const resolveAuthorizedOrganizationIdMock = jest.fn<Promise<string | null>, [unknown]>(async () => authorizedOrgId)
const resolveCredentialsMock = jest.fn<Promise<Record<string, unknown> | null>, [string, unknown]>(async () => null)
const loadAkeneoMappingMock = jest.fn(async () => ({ settings: { products: { locale: 'en_US' } } }))
const syncMappedCustomFieldsMock = jest.fn(async () => undefined)
const createAkeneoImporterMock = jest.fn(async () => ({ syncMappedCustomFields: syncMappedCustomFieldsMock }))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ tenantId, orgId: homeOrgId, sub: 'user-1' }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: (input: unknown) => resolveAuthorizedOrganizationIdMock(input),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...(args as FindWithDecryptionArgs)),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => {
      if (name === 'em') return { kind: 'mock-em' }
      if (name === 'integrationCredentialsService') {
        return { resolve: (id: string, scope: unknown) => resolveCredentialsMock(id, scope) }
      }
      return undefined
    },
  }),
}))

jest.mock('../lib/mapping', () => ({
  loadAkeneoMapping: (...args: unknown[]) => loadAkeneoMappingMock(...(args as [])),
}))

jest.mock('../lib/client', () => ({
  createAkeneoClient: jest.fn(() => ({ kind: 'mock-client' })),
}))

jest.mock('../lib/catalog-importer', () => ({
  createAkeneoImporter: (...args: unknown[]) => createAkeneoImporterMock(...(args as [])),
}))

describe('/api/sync_akeneo/custom-fields organization scope (#13900)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    resolveAuthorizedOrganizationIdMock.mockResolvedValue(authorizedOrgId)
    findWithDecryptionMock.mockResolvedValue([])
    resolveCredentialsMock.mockResolvedValue(null)
  })

  it('scopes GET custom field lookups to the authorized organization rather than auth.orgId', async () => {
    findWithDecryptionMock.mockResolvedValueOnce([
      { entityId: 'catalog:catalog_product', key: 'akeneo_brand' },
      { entityId: 'catalog:catalog_product_variant', key: 'akeneo_size' },
    ])
    const request = new Request('http://localhost/api/sync_akeneo/custom-fields')

    const response = await GET(request)

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      ok: true,
      productKeys: ['akeneo_brand'],
      variantKeys: ['akeneo_size'],
      createdKeys: [],
    })
    expect(resolveAuthorizedOrganizationIdMock).toHaveBeenCalledWith(expect.objectContaining({ request }))
    expect(findWithDecryptionMock).toHaveBeenCalledWith(
      { kind: 'mock-em' },
      CustomFieldDef,
      expect.objectContaining({ organizationId: authorizedOrgId, tenantId }),
      expect.anything(),
      { organizationId: authorizedOrgId, tenantId },
    )
  })

  it('scopes POST credential resolution, mapping lookup, importer, and key reads to the authorized organization', async () => {
    resolveCredentialsMock.mockResolvedValueOnce({ apiUrl: 'https://akeneo.example.com' })
    findWithDecryptionMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ entityId: 'catalog:catalog_product', key: 'akeneo_color' }])
    const request = new Request('http://localhost/api/sync_akeneo/custom-fields', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })

    const response = await POST(request)

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      ok: true,
      productKeys: ['akeneo_color'],
      createdKeys: ['catalog:catalog_product:akeneo_color'],
    })
    const expectedScope = { organizationId: authorizedOrgId, tenantId }
    expect(resolveCredentialsMock).toHaveBeenCalledWith('sync_akeneo', expectedScope)
    expect(loadAkeneoMappingMock).toHaveBeenCalledWith({ kind: 'mock-em' }, 'products', expectedScope)
    expect(createAkeneoImporterMock).toHaveBeenCalledWith({ kind: 'mock-client' }, expectedScope)
    expect(findWithDecryptionMock).toHaveBeenCalledTimes(2)
    for (const call of findWithDecryptionMock.mock.calls) {
      expect(call[2]).toMatchObject(expectedScope)
      expect(call[4]).toEqual(expectedScope)
    }
  })

  it('returns 400, 403, and 422 on missing, forbidden, or invalid organization scope', async () => {
    resolveAuthorizedOrganizationIdMock.mockResolvedValueOnce(null)
    const missingGet = await GET(new Request('http://localhost/api/sync_akeneo/custom-fields'))
    expect(missingGet.status).toBe(400)

    resolveAuthorizedOrganizationIdMock.mockRejectedValueOnce(forbidden())
    const deniedPost = await POST(new Request('http://localhost/api/sync_akeneo/custom-fields', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }))
    expect(deniedPost.status).toBe(403)
    expect(resolveCredentialsMock).not.toHaveBeenCalled()

    resolveAuthorizedOrganizationIdMock.mockRejectedValueOnce(
      new CrudHttpError(
        422,
        { error: 'Invalid selection', code: 'organization_selection_invalid' },
        { headers: { 'set-cookie': 'om_selected_org=; Path=/; Max-Age=0; SameSite=Lax' } },
      ),
    )
    const invalidGet = await GET(new Request('http://localhost/api/sync_akeneo/custom-fields'))
    expect(invalidGet.status).toBe(422)
    expect(invalidGet.headers.get('set-cookie')).toContain('om_selected_org=')
  })
})
