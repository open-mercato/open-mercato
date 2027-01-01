/** @jest-environment node */
import { asValue, createContainer } from 'awilix'
import { customerPortalAccessKey, type CustomerPortalAccess } from '@open-mercato/core/helpers/customerPortalAccess'
import { register } from '../../di'

const mockAuthenticate = jest.fn()
const mockRequireFeatures = jest.fn()
jest.mock('../customerAuth', () => ({
  getCustomerAuthFromRequest: (request: Request) => mockAuthenticate(request),
  requireCustomerFeature: (...args: unknown[]) => mockRequireFeatures(...args),
}))

it('binds feature checks to the authenticated session and the request-scoped portal RBAC service', async () => {
  const container = createContainer()
  register(container)
  const scope = container.createScope()
  const rbac = { userHasAllFeatures: jest.fn() }
  scope.register({ customerRbacService: asValue(rbac) })
  const authenticate = scope.resolve<CustomerPortalAccess>(customerPortalAccessKey)
  const auth = { sub: 'person', tenantId: 'tenant', orgId: 'organization' }
  const request = new Request('http://localhost/portal')
  mockAuthenticate.mockResolvedValueOnce(null).mockResolvedValueOnce(auth)
  await expect(authenticate(request)).resolves.toBeNull()
  expect(mockRequireFeatures).not.toHaveBeenCalled()
  const session = await authenticate(request)
  expect(mockAuthenticate).toHaveBeenCalledWith(request)
  expect(session?.auth).toBe(auth)
  const refusal = new Response(null, { status: 403 })
  mockRequireFeatures.mockRejectedValueOnce(refusal)
  await expect(session?.requireFeatures(['portal.test.view'])).rejects.toBe(refusal)
  expect(mockRequireFeatures).toHaveBeenCalledWith(auth, ['portal.test.view'], rbac)
  await scope.dispose()
  await container.dispose()
})
