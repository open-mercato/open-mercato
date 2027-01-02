const resolveFeatureOrganizationAccessMock = jest.fn(async () => ({ unrestricted: true }))
const containerResolveMock = jest.fn((key: string) => {
  if (key === 'rbacService') return { resolveFeatureOrganizationAccess: resolveFeatureOrganizationAccessMock }
  if (key === 'em') return {}
  return undefined
})
const findUpgradeActionMock = jest.fn()
const isSelectionRejectedByFeatureScopeMock = jest.fn(() => false)
const resolveOrganizationScopeForRequestMock = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({ resolve: containerResolveMock })),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (key: string) => `t:${key}` })),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveFeatureCheckContext: jest.fn(async () => ({
    scope: {
      tenantId: 'tenant-1',
      selectedId: 'org-1',
      filterIds: ['org-1'],
      allowedIds: ['org-1'],
    },
    organizationId: 'org-1',
    allowedOrganizationIds: ['org-1'],
  })),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => isSelectionRejectedByFeatureScopeMock(...args),
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeForRequestMock(...args),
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
import { bindRouteFeatureContext } from '@open-mercato/shared/lib/access/routeContext'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { CLEAR_SELECTED_ORG_COOKIE } from '../../../lib/authorizedOrgScope'
import { GET, metadata, POST } from '../route'
import {
  executeUpgradeAction,
  listPendingUpgradeActions,
  UpgradeActionError,
  UpgradeActionPostCommitError,
} from '../../../services/upgradeActionsService'

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  getTelemetryRuntime: jest.fn(),
}))

const executeMock = executeUpgradeAction as jest.Mock
const listPendingMock = listPendingUpgradeActions as jest.Mock
const resolveFeatureCheckContextMock = resolveFeatureCheckContext as jest.Mock

function getRequest(headers?: Record<string, string>): Request {
  return new Request('http://localhost/api/upgrade_actions/actions', {
    method: 'GET',
    headers,
  })
}

function postRequest(headers?: Record<string, string>, body: Record<string, unknown> = { actionId: 'cart.register-sweeper-schedules' }): Request {
  return new Request('http://localhost/api/upgrade_actions/actions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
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
  beforeEach(() => {
    jest.clearAllMocks()
    isSelectionRejectedByFeatureScopeMock.mockReturnValue(false)
    jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
    resolveFeatureCheckContextMock.mockResolvedValue({
      scope: {
        tenantId: 'tenant-1',
        selectedId: 'org-1',
        filterIds: ['org-1'],
        allowedIds: ['org-1'],
      },
      organizationId: 'org-1',
      allowedOrganizationIds: ['org-1'],
    })
  })

  it.each(['GET', 'POST'] as const)('rejects unauthenticated %s before resolving services', async (method) => {
    containerResolveMock.mockClear()
    jest.mocked(getAuthFromRequest).mockResolvedValueOnce(null)
    const response = method === 'GET'
      ? await GET(getRequest())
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
    isSelectionRejectedByFeatureScopeMock.mockReturnValue(false)
    jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
    resolveFeatureCheckContextMock.mockResolvedValue({
      scope: {
        tenantId: 'tenant-1',
        selectedId: 'org-1',
        filterIds: ['org-1'],
        allowedIds: ['org-1'],
      },
      organizationId: 'org-1',
      allowedOrganizationIds: ['org-1'],
    })
    resolveFeatureOrganizationAccessMock.mockResolvedValue({ unrestricted: true })
  })

  it('hides tenant-wide actions from organization-scoped administrators and falls through to organization actions', async () => {
    resolveFeatureOrganizationAccessMock.mockResolvedValueOnce({ unrestricted: false })
    listPendingMock.mockResolvedValueOnce([action, orgAction])
    const response = await GET(getRequest())
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      actions: [{ id: orgAction.id, version: orgAction.version }],
    })
    expect(resolveFeatureOrganizationAccessMock).toHaveBeenCalledWith('user-1', ['configs.manage'], { tenantId: 'tenant-1' })
  })

  it('exposes tenant-wide actions to callers with unrestricted tenant-wide configs.manage authority', async () => {
    resolveFeatureOrganizationAccessMock.mockResolvedValueOnce({ unrestricted: true })
    listPendingMock.mockResolvedValueOnce([action, orgAction])
    const response = await GET(getRequest())
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      actions: [{ id: action.id, version: action.version }],
    })
  })

  it('scopes listPendingUpgradeActions to the selected authorized organization instead of home auth.orgId', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValueOnce({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-home' })
    resolveFeatureCheckContextMock.mockResolvedValueOnce({
      scope: {
        tenantId: 'tenant-1',
        selectedId: 'org-b',
        filterIds: ['org-b'],
        allowedIds: ['org-b'],
      },
      organizationId: 'org-b',
      allowedOrganizationIds: ['org-b'],
    })
    listPendingMock.mockResolvedValueOnce([orgAction])
    const response = await GET(getRequest({ cookie: 'om_selected_org=org-b' }))
    expect(response.status).toBe(200)
    expect(listPendingMock).toHaveBeenCalledWith(expect.anything(), {
      tenantId: 'tenant-1',
      organizationId: 'org-b',
      version: '1.0.0',
    })
  })

  it('returns 422 and clears om_selected_org cookie on stale rejected selection', async () => {
    resolveFeatureCheckContextMock.mockResolvedValueOnce({
      scope: {
        tenantId: 'tenant-1',
        selectedId: null,
        filterIds: ['org-1'],
        allowedIds: ['org-1'],
        selectionRejected: true,
      },
      organizationId: 'org-1',
      allowedOrganizationIds: ['org-1'],
    })
    const response = await GET(getRequest({ cookie: 'om_selected_org=org-stale' }))
    expect(response.status).toBe(422)
    expect(response.headers.get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)
    await expect(response.json()).resolves.toEqual({
      error: 't:directory.errors.organizationSelectionInvalid',
      code: 'organization_selection_invalid',
    })
    expect(listPendingMock).not.toHaveBeenCalled()
  })

  it('returns 403 without Set-Cookie when selection is rejected by feature scope', async () => {
    isSelectionRejectedByFeatureScopeMock.mockReturnValueOnce(true)
    resolveFeatureCheckContextMock.mockResolvedValueOnce({
      scope: {
        tenantId: 'tenant-1',
        selectedId: null,
        filterIds: [],
        allowedIds: ['org-b'],
        selectionRejected: true,
      },
      organizationId: 'org-home',
      allowedOrganizationIds: ['org-b'],
    })
    const response = await GET(getRequest({ cookie: 'om_selected_org=org-home' }))
    expect(response.status).toBe(403)
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(listPendingMock).not.toHaveBeenCalled()
  })

  it('returns 403 when featureContext reports outsideScope', async () => {
    resolveFeatureCheckContextMock.mockResolvedValueOnce({
      scope: {
        tenantId: 'tenant-1',
        selectedId: null,
        filterIds: [],
        allowedIds: ['org-b'],
      },
      organizationId: null,
      allowedOrganizationIds: ['org-b'],
      outsideScope: true,
    })
    const response = await GET(getRequest({ cookie: 'om_selected_org=org-home' }))
    expect(response.status).toBe(403)
    expect(listPendingMock).not.toHaveBeenCalled()
  })

  it('fails closed with 400 on __all__ selection instead of falling back to home auth.orgId', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValueOnce({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-home' })
    resolveFeatureCheckContextMock.mockResolvedValueOnce({
      scope: {
        tenantId: 'tenant-1',
        selectedId: null,
        filterIds: null,
        allowedIds: null,
      },
      organizationId: 'org-home',
      allowedOrganizationIds: null,
    })
    const response = await GET(getRequest({ cookie: 'om_selected_org=__all__' }))
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({
      code: 'organization_scope_required',
    })
    expect(listPendingMock).not.toHaveBeenCalled()
  })

  it('fails closed with 403 for unselected non-superadmin whose home org is outside allowedIds', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValueOnce({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-home' })
    resolveFeatureCheckContextMock.mockResolvedValueOnce({
      scope: {
        tenantId: 'tenant-1',
        selectedId: null,
        filterIds: ['org-b'],
        allowedIds: ['org-b'],
      },
      organizationId: 'org-b',
      allowedOrganizationIds: ['org-b'],
    })
    const response = await GET(getRequest())
    expect(response.status).toBe(403)
    expect(listPendingMock).not.toHaveBeenCalled()
  })

  it('fails closed with 400 on unresolved scope sentinel and 403 on cross-tenant mismatch', async () => {
    resolveFeatureCheckContextMock.mockResolvedValueOnce({
      scope: { tenantId: null, selectedId: null, filterIds: null, allowedIds: null },
      organizationId: null,
      allowedOrganizationIds: null,
    })
    const unresolvedResponse = await GET(getRequest())
    expect(unresolvedResponse.status).toBe(400)
    expect(listPendingMock).not.toHaveBeenCalled()

    resolveFeatureCheckContextMock.mockResolvedValueOnce({
      scope: { tenantId: 'tenant-other', selectedId: 'org-1', filterIds: ['org-1'], allowedIds: ['org-1'] },
      organizationId: 'org-1',
      allowedOrganizationIds: ['org-1'],
    })
    const crossTenantResponse = await GET(getRequest())
    expect(crossTenantResponse.status).toBe(403)
    expect(listPendingMock).not.toHaveBeenCalled()
  })

  it('omits duplicate requiredFeatures when the dispatcher already bound configs.manage on the request', async () => {
    const req = getRequest({ cookie: 'om_selected_org=org-1' })
    bindRouteFeatureContext(req, {
      requireFeatures: ['configs.manage'],
      effectiveOrganizationId: 'org-1',
    })
    listPendingMock.mockResolvedValueOnce([])
    const response = await GET(req)
    expect(response.status).toBe(200)
    expect(resolveFeatureCheckContextMock).toHaveBeenCalledWith({
      container: expect.anything(),
      auth: expect.objectContaining({ sub: 'user-1' }),
      request: req,
    })
  })

  it('passes requiredFeatures on direct requests without bound dispatcher route context', async () => {
    const req = getRequest({ cookie: 'om_selected_org=org-1' })
    listPendingMock.mockResolvedValueOnce([])
    const response = await GET(req)
    expect(response.status).toBe(200)
    expect(resolveFeatureCheckContextMock).toHaveBeenCalledWith({
      container: expect.anything(),
      auth: expect.objectContaining({ sub: 'user-1' }),
      request: req,
      requiredFeatures: ['configs.manage'],
    })
  })

  it('routes transient DB and unexpected errors on GET through toRouteErrorResponse with telemetry', async () => {
    const transient = Object.assign(new Error('sorry, too many clients already'), { code: '53300' })
    const reportError = jest.fn()
    jest.mocked(getTelemetryRuntime).mockReturnValueOnce({ reportError } as ReturnType<typeof getTelemetryRuntime>)
    listPendingMock.mockRejectedValueOnce(transient)
    const transientResponse = await GET(getRequest({ 'x-request-id': 'upgrade-get-503' }))
    expect(transientResponse.status).toBe(503)
    expect(transientResponse.headers.get('Retry-After')).toBe('2')
    expect(reportError).toHaveBeenCalledWith(transient, {
      module: 'upgrade_actions',
      code: 'upgrade_actions.list_failed',
      attributes: { requestId: 'upgrade-get-503', errorCode: 'DATABASE_UNAVAILABLE' },
    })

    const unexpected = new Error('boom')
    const reportError500 = jest.fn()
    jest.mocked(getTelemetryRuntime).mockReturnValueOnce({ reportError: reportError500 } as ReturnType<typeof getTelemetryRuntime>)
    listPendingMock.mockRejectedValueOnce(unexpected)
    const unexpectedResponse = await GET(getRequest({ 'x-request-id': 'upgrade-get-500' }))
    expect(unexpectedResponse.status).toBe(500)
    await expect(unexpectedResponse.json()).resolves.toEqual({
      error: 'Failed to load upgrade actions',
      requestId: 'upgrade-get-500',
    })
    expect(reportError500).toHaveBeenCalledWith(unexpected, {
      module: 'upgrade_actions',
      code: 'upgrade_actions.list_failed',
      attributes: { requestId: 'upgrade-get-500' },
    })
  })
})

describe('POST /api/upgrade_actions/actions', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    isSelectionRejectedByFeatureScopeMock.mockReturnValue(false)
    jest.mocked(getTelemetryRuntime).mockReset()
    jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
    resolveFeatureCheckContextMock.mockResolvedValue({
      scope: {
        tenantId: 'tenant-1',
        selectedId: 'org-1',
        filterIds: ['org-1'],
        allowedIds: ['org-1'],
      },
      organizationId: 'org-1',
      allowedOrganizationIds: ['org-1'],
    })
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

  it('routes transient DB errors during tenant-wide authority lookup through toRouteErrorResponse', async () => {
    const failure = Object.assign(new Error('sorry, too many clients already'), { code: '53300' })
    const reportError = jest.fn()
    jest.mocked(getTelemetryRuntime).mockReturnValueOnce({ reportError } as ReturnType<typeof getTelemetryRuntime>)
    resolveFeatureOrganizationAccessMock.mockRejectedValueOnce(failure)
    const response = await POST(postRequest({ 'x-request-id': 'upgrade-auth-503' }))
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('2')
    expect(reportError).toHaveBeenCalledWith(failure, {
      module: 'upgrade_actions',
      code: 'upgrade_actions.execute_failed',
      attributes: { requestId: 'upgrade-auth-503', errorCode: 'DATABASE_UNAVAILABLE' },
    })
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

  it('returns a sanitized 500 with requestId and reports telemetry when the action itself fails', async () => {
    const failure = new Error('handler blew up: secret_table_name')
    const reportError = jest.fn()
    jest.mocked(getTelemetryRuntime).mockReturnValueOnce({ reportError } as ReturnType<typeof getTelemetryRuntime>)
    executeMock.mockRejectedValueOnce(failure)
    const response = await POST(postRequest({ 'x-request-id': 'upgrade-req-1' }))
    expect(response.status).toBe(500)
    expect(response.headers.get('x-request-id')).toBe('upgrade-req-1')
    const body = await response.json()
    expect(body).toEqual({
      error: 't:upgrades.runFailed',
      details: null,
      requestId: 'upgrade-req-1',
    })
    expect(JSON.stringify(body)).not.toContain('handler blew up')
    expect(reportError).toHaveBeenCalledWith(failure, {
      module: 'upgrade_actions',
      code: 'upgrade_actions.execute_failed',
      attributes: { requestId: 'upgrade-req-1' },
    })
  })

  it('returns a retryable 503 with Retry-After on a transient database failure', async () => {
    const failure = Object.assign(new Error('sorry, too many clients already'), { code: '53300' })
    const reportError = jest.fn()
    jest.mocked(getTelemetryRuntime).mockReturnValueOnce({ reportError } as ReturnType<typeof getTelemetryRuntime>)
    executeMock.mockRejectedValueOnce(failure)
    const response = await POST(postRequest({ 'x-request-id': 'upgrade-req-503' }))
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('2')
    expect(response.headers.get('x-request-id')).toBe('upgrade-req-503')
    await expect(response.json()).resolves.toEqual({
      error: 't:api.errors.databaseUnavailable',
      code: 'DATABASE_UNAVAILABLE',
      requestId: 'upgrade-req-503',
    })
    expect(reportError).toHaveBeenCalledWith(failure, {
      module: 'upgrade_actions',
      code: 'upgrade_actions.execute_failed',
      attributes: { requestId: 'upgrade-req-503', errorCode: 'DATABASE_UNAVAILABLE' },
    })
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

  it('executes strictly in the authorized selected organization rather than home auth.orgId', async () => {
    findUpgradeActionMock.mockReturnValueOnce(orgAction)
    jest.mocked(getAuthFromRequest).mockResolvedValueOnce({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-home' })
    resolveFeatureCheckContextMock.mockResolvedValueOnce({
      scope: {
        tenantId: 'tenant-1',
        selectedId: 'org-b',
        filterIds: ['org-b'],
        allowedIds: ['org-b'],
      },
      organizationId: 'org-b',
      allowedOrganizationIds: ['org-b'],
    })
    executeMock.mockResolvedValueOnce({ action: orgAction, status: 'completed' })

    const response = await POST(
      postRequest({ cookie: 'om_selected_org=org-b' }, { actionId: orgAction.id }),
    )
    expect(response.status).toBe(200)
    expect(executeMock).toHaveBeenLastCalledWith(expect.anything(), {
      actionId: orgAction.id,
      tenantId: 'tenant-1',
      organizationId: 'org-b',
      version: '1.0.0',
      allowTenantWide: false,
    })
  })

  it('returns 422 without Set-Cookie on POST when selection is rejected as stale', async () => {
    resolveFeatureCheckContextMock.mockResolvedValueOnce({
      scope: {
        tenantId: 'tenant-1',
        selectedId: null,
        filterIds: ['org-1'],
        allowedIds: ['org-1'],
        selectionRejected: true,
      },
      organizationId: 'org-1',
      allowedOrganizationIds: ['org-1'],
    })
    const response = await POST(postRequest({ cookie: 'om_selected_org=org-stale' }))
    expect(response.status).toBe(422)
    expect(response.headers.get('set-cookie')).toBeNull()
    await expect(response.json()).resolves.toMatchObject({
      code: 'organization_selection_invalid',
    })
    expect(executeMock).not.toHaveBeenCalled()
  })

  it('rejects forged organizationId, organization_id, and tenantId in POST body with 403', async () => {
    const forgedOrgRes = await POST(
      postRequest(undefined, { actionId: orgAction.id, organizationId: 'org-other' }),
    )
    expect(forgedOrgRes.status).toBe(403)
    expect(executeMock).not.toHaveBeenCalled()

    const forgedSnakeOrgRes = await POST(
      postRequest(undefined, { actionId: orgAction.id, organization_id: 'org-other' }),
    )
    expect(forgedSnakeOrgRes.status).toBe(403)
    expect(executeMock).not.toHaveBeenCalled()

    const forgedTenantRes = await POST(
      postRequest(undefined, { actionId: orgAction.id, tenantId: 'tenant-other' }),
    )
    expect(forgedTenantRes.status).toBe(403)
    expect(executeMock).not.toHaveBeenCalled()

    const forgedSnakeTenantRes = await POST(
      postRequest(undefined, { actionId: orgAction.id, tenant_id: 'tenant-other' }),
    )
    expect(forgedSnakeTenantRes.status).toBe(403)
    expect(executeMock).not.toHaveBeenCalled()
  })

  it('returns 409 ORGANIZATION_SELECTION_ADJUSTED on POST when featureContext marks selection adjusted', async () => {
    resolveFeatureCheckContextMock.mockResolvedValueOnce({
      scope: {
        tenantId: 'tenant-1',
        selectedId: 'org-1',
        filterIds: ['org-1'],
        allowedIds: ['org-1'],
      },
      organizationId: 'org-1',
      allowedOrganizationIds: ['org-1'],
      adjusted: true,
    })
    const response = await POST(postRequest())
    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toMatchObject({
      code: 'ORGANIZATION_SELECTION_ADJUSTED',
    })
    expect(executeMock).not.toHaveBeenCalled()
  })

  it('fails closed with 400 on POST with __all__ cookie and does not execute on home org', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValueOnce({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-home' })
    resolveFeatureCheckContextMock.mockResolvedValueOnce({
      scope: { tenantId: 'tenant-1', selectedId: null, filterIds: null, allowedIds: null },
      organizationId: 'org-home',
      allowedOrganizationIds: null,
    })
    const response = await POST(postRequest({ cookie: 'om_selected_org=__all__' }))
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({
      code: 'organization_scope_required',
    })
    expect(executeMock).not.toHaveBeenCalled()
  })

  it('resolves superadmin unselected POST through validated home org scope', async () => {
    findUpgradeActionMock.mockReturnValueOnce(orgAction)
    jest.mocked(getAuthFromRequest).mockResolvedValueOnce({
      sub: 'super-1',
      tenantId: 'tenant-1',
      orgId: 'org-home',
      isSuperAdmin: true,
    })
    resolveFeatureCheckContextMock.mockResolvedValueOnce({
      scope: { tenantId: 'tenant-1', selectedId: null, filterIds: null, allowedIds: null },
      organizationId: null,
      allowedOrganizationIds: null,
    })
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      selectedId: 'org-home',
      filterIds: ['org-home'],
      allowedIds: null,
    })
    executeMock.mockResolvedValueOnce({ action: orgAction, status: 'completed' })

    const response = await POST(postRequest(undefined, { actionId: orgAction.id }))
    expect(response.status).toBe(200)
    expect(executeMock).toHaveBeenLastCalledWith(expect.anything(), {
      actionId: orgAction.id,
      tenantId: 'tenant-1',
      organizationId: 'org-home',
      version: '1.0.0',
      allowTenantWide: false,
    })
  })
})
