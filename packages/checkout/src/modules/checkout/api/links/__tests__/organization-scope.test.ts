import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { loadCustomFieldValues } from '@open-mercato/shared/lib/crud/custom-fields'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findAndCountWithDecryption, findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CheckoutLink } from '../../../data/entities'
import { DELETE, GET as getLink, PUT } from '../[id]/route'
import { GET as listLinks, POST } from '../route'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({ loadCustomFieldValues: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findAndCountWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(async () => []),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const homeOrg = '22222222-2222-4222-8222-222222222222'
const selectedOrg = '33333333-3333-4333-8333-333333333333'
const linkId = '44444444-4444-4444-8444-444444444444'
const auth = { sub: 'checkout-staff', tenantId, orgId: homeOrg }
const loadAcl = jest.fn()
const execute = jest.fn()
const em = {
  find: jest.fn(async (_entity: unknown, where: { tenant: string; id: { $in: string[] } }) =>
    where.tenant === tenantId
      ? where.id.$in.filter((id) => [homeOrg, selectedOrg].includes(id)).map((id) => ({ id }))
      : [],
  ),
}

function request(path = '', method = 'GET', organizationId = selectedOrg) {
  return new Request(`https://merchant.example/api/checkout/links${path}`, {
    method,
    headers: { cookie: `om_selected_org=${organizationId}` },
    body: method === 'POST' || method === 'PUT' ? JSON.stringify({ name: 'Donation' }) : undefined,
  })
}

describe('staff pay link organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(getAuthFromRequest).mockResolvedValue(auth)
    loadAcl.mockResolvedValue({ isSuperAdmin: false, organizations: [homeOrg, selectedOrg] })
    execute.mockResolvedValue({ result: { id: linkId, slug: 'donation', ok: true }, logEntry: null })
    jest.mocked(createRequestContainer).mockResolvedValue({
      resolve: (name: string) => {
        const services: Record<string, unknown> = { em, commandBus: { execute }, rbacService: { loadAcl } }
        return services[name]
      },
    } as unknown as Awaited<ReturnType<typeof createRequestContainer>>)
    jest.mocked(findAndCountWithDecryption).mockResolvedValue([[], 0])
    jest.mocked(findOneWithDecryption).mockResolvedValue(Object.assign(new CheckoutLink(), { id: linkId }))
    jest.mocked(loadCustomFieldValues).mockResolvedValue({})
  })

  it('lists only records in the selected tenant and organization', async () => {
    expect((await listLinks(request())).status).toBe(200)
    expect(findAndCountWithDecryption).toHaveBeenCalledWith(
      em, CheckoutLink, { tenantId, organizationId: selectedOrg, deletedAt: null },
      expect.any(Object), { tenantId, organizationId: selectedOrg },
    )
  })

  it('loads the link and its custom fields in the selected organization', async () => {
    expect((await getLink(request(`/${linkId}`), { params: { id: linkId } })).status).toBe(200)
    expect(findOneWithDecryption).toHaveBeenCalledWith(
      em, CheckoutLink, { id: linkId, tenantId, organizationId: selectedOrg, deletedAt: null },
      undefined, { tenantId, organizationId: selectedOrg },
    )
    expect(loadCustomFieldValues).toHaveBeenCalledWith(expect.objectContaining({
      tenantIdByRecord: { [linkId]: tenantId },
      organizationIdByRecord: { [linkId]: selectedOrg },
    }))
  })

  it.each([
    ['checkout.link.create', 201, () => POST(request('', 'POST'))],
    ['checkout.link.update', 200, () => PUT(request(`/${linkId}`, 'PUT'), { params: { id: linkId } })],
    ['checkout.link.delete', 200, () => DELETE(request(`/${linkId}`, 'DELETE'), { params: { id: linkId } })],
  ] as const)('runs %s in the selected organization', async (command, status, run) => {
    expect((await run()).status).toBe(status)
    expect(execute).toHaveBeenCalledWith(command, expect.objectContaining({
      ctx: expect.objectContaining({
        auth: { ...auth, orgId: selectedOrg },
        selectedOrganizationId: selectedOrg,
        organizationIds: [selectedOrg],
      }),
    }))
    expect(auth.orgId).toBe(homeOrg)
  })

  it('denies access when the caller has no organization grants', async () => {
    loadAcl.mockResolvedValue({ isSuperAdmin: false, organizations: [] })
    expect((await listLinks(request())).status).toBe(403)
    expect((await POST(request('', 'POST'))).status).toBe(403)
    expect(findAndCountWithDecryption).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })
})
