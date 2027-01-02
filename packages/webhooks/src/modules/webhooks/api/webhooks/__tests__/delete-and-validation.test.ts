/** @jest-environment node */

import { createCommandHarness } from '../../../__tests__/helpers/commandHarness'

const VALID_ID = '123e4567-e89b-42d3-a456-426614174077'
const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222'

let organizationScope: Record<string, unknown>
const mockFindOneWithDecryption = jest.fn()
const { container: mockContainer, em: mockEm, log } = createCommandHarness()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ sub: 'user-1', tenantId: TENANT_ID, orgId: ORGANIZATION_ID }),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: async () => mockContainer }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  ...jest.requireActual<typeof import('@open-mercato/core/modules/directory/utils/organizationScope')>('@open-mercato/core/modules/directory/utils/organizationScope'),
  resolveOrganizationScopeForRequest: async () => organizationScope,
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

import { DELETE } from '../route'

function remove(id: string) {
  return DELETE(new Request(`http://localhost/api/webhooks?id=${id}`, { method: 'DELETE' }))
}

describe('DELETE /api/webhooks hardening (WHK-11, WHK-16)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    organizationScope = {
      tenantId: TENANT_ID,
      selectedId: ORGANIZATION_ID,
      filterIds: [ORGANIZATION_ID],
      allowedIds: [ORGANIZATION_ID],
    }
  })

  it('returns uniform 404 (not 403 oracle) and scopes the lookup to the tenant and organization', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(null)

    const response = await remove(VALID_ID)

    expect(response.status).toBe(404)
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { id: VALID_ID, tenantId: TENANT_ID, deletedAt: null, organizationId: { $in: [ORGANIZATION_ID] } },
      expect.objectContaining({ lockMode: expect.anything() }),
      { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID },
    )
    expect(mockEm.commit).not.toHaveBeenCalled()
    expect(log).not.toHaveBeenCalled()
  })

  it('rejects a malformed id without querying the database', async () => {
    expect((await remove('not-a-uuid')).status).toBe(400)
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
  })

  it('refuses callers without any organization and callers who did not select one', async () => {
    organizationScope = { tenantId: TENANT_ID, selectedId: null, filterIds: [], allowedIds: [] }
    expect((await remove(VALID_ID)).status).toBe(403)

    organizationScope = { tenantId: TENANT_ID, selectedId: null, filterIds: null, allowedIds: null }
    expect((await remove(VALID_ID)).status).toBe(400)

    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
  })
})
