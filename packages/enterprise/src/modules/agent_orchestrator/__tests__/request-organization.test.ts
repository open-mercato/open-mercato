/** @jest-environment node */
import type { AwilixContainer } from 'awilix'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveRequestOrganizationId } from '../lib/requestOrganization'

const resolveScope = jest.fn()

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveScope(...args),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const HOME_ORG = '22222222-2222-4222-8222-222222222222'
const SELECTED_ORG = '33333333-3333-4333-8333-333333333333'

const auth = { sub: 'user-1', tenantId: TENANT, orgId: HOME_ORG }
const container = {} as AwilixContainer
const req = new Request('http://localhost/api/agent_orchestrator/runs')

beforeEach(() => {
  resolveScope.mockReset()
})

describe('resolveRequestOrganizationId', () => {
  it('returns the organization selected in the switcher instead of the home organization', async () => {
    resolveScope.mockResolvedValue({ selectedId: SELECTED_ORG, filterIds: [SELECTED_ORG], allowedIds: [HOME_ORG, SELECTED_ORG], tenantId: TENANT })
    await expect(resolveRequestOrganizationId({ req, auth, container })).resolves.toBe(SELECTED_ORG)
    expect(resolveScope).toHaveBeenCalledWith({ container, auth, request: req })
  })

  it('falls back to the home organization when no single organization is selected', async () => {
    resolveScope.mockResolvedValue({ selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT })
    await expect(resolveRequestOrganizationId({ req, auth, container })).resolves.toBe(HOME_ORG)
  })

  it('returns null without a selection or a home organization', async () => {
    resolveScope.mockResolvedValue({ selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT })
    await expect(resolveRequestOrganizationId({ req, auth: { ...auth, orgId: null }, container })).resolves.toBeNull()
  })

  it('denies with a 403 when the organization scope is explicitly empty', async () => {
    resolveScope.mockResolvedValue({ selectedId: null, filterIds: [], allowedIds: [], tenantId: TENANT })
    const error = await resolveRequestOrganizationId({ req, auth, container }).catch((err: unknown) => err)
    expect(isCrudHttpError(error)).toBe(true)
    expect((error as { status: number }).status).toBe(403)
  })

  it('denies with a 403 when home org A is outside a role limited to org B and nothing is selected (#13898)', async () => {
    resolveScope.mockResolvedValue({ selectedId: null, filterIds: [SELECTED_ORG], allowedIds: [SELECTED_ORG], tenantId: TENANT })
    const error = await resolveRequestOrganizationId({ req, auth, container }).catch((err: unknown) => err)
    expect(isCrudHttpError(error)).toBe(true)
    expect((error as { status: number }).status).toBe(403)
  })
})
