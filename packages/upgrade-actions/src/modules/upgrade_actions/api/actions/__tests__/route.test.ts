const resolveFeatureOrganizationAccessMock = jest.fn(async () => ({ unrestricted: true }))
const containerResolveMock = jest.fn((key: string) => {
  if (key === 'rbacService') return { resolveFeatureOrganizationAccess: resolveFeatureOrganizationAccessMock }
  if (key === 'em') return {}
  return undefined
})
const findUpgradeActionMock = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: 'user-1', tenantId: 'tenant-1' })),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({ resolve: containerResolveMock })),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (key: string) => `t:${key}` })),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveFeatureCheckContext: jest.fn(async () => ({ scope: { tenantId: 'tenant-1' }, organizationId: 'org-1' })),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScopeFilter', () => ({
  resolveSingleOrganizationIdOrDeny: jest.fn(() => 'org-1'),
}))
jest.mock('../../../lib/upgrade-actions', () => ({
  findUpgradeAction: (...args: unknown[]) => findUpgradeActionMock(...args),
}))
jest.mock('../../../services/upgradeActionsService', () => {
  const actual = jest.requireActual('../../../services/upgradeActionsService')
  return {
    ...actual,
    isUpgradeActionsEnabled: jest.fn(() => true),
    getCurrentVersion: jest.fn(() => '1.0.0'),
    listPendingUpgradeActions: jest.fn(async () => []),
    executeUpgradeAction: jest.fn(),
  }
})

import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { GET, metadata, POST } from '../route'
import {
  executeUpgradeAction,
  listPendingUpgradeActions,
  UpgradeActionError,
  UpgradeActionPostCommitError,
} from '../../../services/upgradeActionsService'

const executeMock = executeUpgradeAction as jest.Mock
const listPendingMock = listPendingUpgradeActions as jest.Mock

function postRequest(): Request {
  return new Request('http://localhost/api/upgrade_actions/actions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ actionId: 'cart.register-sweeper-schedules' }),
  })
}

const action = {
  id: 'cart.register-sweeper-schedules',
  version: '0.9.1',
  messageKey: 'cart.message',
  ctaKey: 'cart.cta',
  successKey: 'cart.success',
  scope: 'tenant' as const,
}
const orgAction = {
  id: 'customers.seed-interaction-statuses',
  version: '0.6.5',
  messageKey: 'customers.message',
  ctaKey: 'customers.cta',
  successKey: 'customers.success',
  scope: 'organization' as const,
}

describe('the upgrade actions API', () => {
  it.each(['GET', 'POST'] as const)('rejects unauthenticated %s before resolving services', async (method) => {
    containerResolveMock.mockClear()
    jest.mocked(getAuthFromRequest).mockResolvedValueOnce(null)
    const response = method === 'GET'
      ? await GET(new Request('http://localhost/api/upgrade_actions/actions'))
      : await POST(postRequest())
    expect(response.status).toBe(401)
    expect(containerResolveMock).not.toHaveBeenCalled()
  })

  it.each(['GET', 'POST'] as const)('requires the Configs permission for %s', (method) => {
    expect(metadata[method]).toEqual({ requireAuth: true, requireFeatures: ['configs.manage'] })
  })
})

describe('GET /api/upgrade_actions/actions', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    resolveFeatureOrganizationAccessMock.mockResolvedValue({ unrestricted: true })
  })

  it('hides tenant-wide actions from organization-scoped administrators and falls through to organization actions', async () => {
    resolveFeatureOrganizationAccessMock.mockResolvedValueOnce({ unrestricted: false })
    listPendingMock.mockResolvedValueOnce([action, orgAction])
    const response = await GET(new Request('http://localhost/api/upgrade_actions/actions'))
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      actions: [{ id: orgAction.id, version: orgAction.version }],
    })
    expect(resolveFeatureOrganizationAccessMock).toHaveBeenCalledWith('user-1', ['configs.manage'], { tenantId: 'tenant-1' })
  })

  it('exposes tenant-wide actions to callers with unrestricted tenant-wide configs.manage authority', async () => {
    resolveFeatureOrganizationAccessMock.mockResolvedValueOnce({ unrestricted: true })
    listPendingMock.mockResolvedValueOnce([action, orgAction])
    const response = await GET(new Request('http://localhost/api/upgrade_actions/actions'))
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      actions: [{ id: action.id, version: action.version }],
    })
  })
})

describe('POST /api/upgrade_actions/actions', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    resolveFeatureOrganizationAccessMock.mockResolvedValue({ unrestricted: true })
    findUpgradeActionMock.mockReturnValue(action)
  })

  it('denies organization-scoped administrators from executing a tenant-wide action with 403', async () => {
    resolveFeatureOrganizationAccessMock.mockResolvedValueOnce({ unrestricted: false })
    const response = await POST(postRequest())
    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({
      error: 't:upgrades.tenantScopeRequired',
      code: 'UPGRADE_ACTION_TENANT_SCOPE_REQUIRED',
    })
    expect(executeMock).not.toHaveBeenCalled()
  })

  it('fails closed with 403 when rbacService is unregistered on a tenant-wide action', async () => {
    containerResolveMock.mockImplementationOnce(() => {
      const error = new Error("Could not resolve 'rbacService'.")
      error.name = 'AwilixResolutionError'
      throw error
    })
    const response = await POST(postRequest())
    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({
      error: 't:upgrades.tenantScopeRequired',
      code: 'UPGRADE_ACTION_TENANT_SCOPE_REQUIRED',
    })
    expect(executeMock).not.toHaveBeenCalled()
  })

  it('maps UPGRADE_ACTION_TENANT_SCOPE_REQUIRED from the runner to 403', async () => {
    findUpgradeActionMock.mockReturnValueOnce(undefined)
    executeMock.mockRejectedValueOnce(new UpgradeActionError('UPGRADE_ACTION_TENANT_SCOPE_REQUIRED'))
    const response = await POST(postRequest())
    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({
      error: 't:upgrades.tenantScopeRequired',
      code: 'UPGRADE_ACTION_TENANT_SCOPE_REQUIRED',
    })
  })

  it('reports a committed action as completed when only a post-commit step failed', async () => {
    executeMock.mockRejectedValueOnce(new UpgradeActionPostCommitError(action as never, [new Error('redis down')]))
    const response = await POST(postRequest())
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ status: 'completed', message: 't:cart.success', version: '1.0.0' })
  })

  it('still answers 500 when the action itself failed', async () => {
    executeMock.mockRejectedValueOnce(new Error('handler blew up'))
    const response = await POST(postRequest())
    expect(response.status).toBe(500)
  })

  it('passes the request scope and tenant-wide authorization to the runner', async () => {
    executeMock.mockResolvedValueOnce({ action, status: 'completed' })
    const response = await POST(postRequest())
    expect(response.status).toBe(200)
    expect(executeMock).toHaveBeenLastCalledWith(expect.anything(), {
      actionId: 'cart.register-sweeper-schedules',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      version: '1.0.0',
      allowTenantWide: true,
    })
  })
})
