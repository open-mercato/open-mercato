jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: 'user-1', tenantId: 'tenant-1' })),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({ resolve: jest.fn() })),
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
jest.mock('../../../services/upgradeActionsService', () => {
  const actual = jest.requireActual('../../../services/upgradeActionsService')
  return {
    ...actual,
    isUpgradeActionsEnabled: jest.fn(() => true),
    getCurrentVersion: jest.fn(() => '1.0.0'),
    executeUpgradeAction: jest.fn(),
  }
})

import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { metadata, POST } from '../route'
import { executeUpgradeAction, UpgradeActionPostCommitError } from '../../../services/upgradeActionsService'

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  getTelemetryRuntime: jest.fn(),
}))

const executeMock = executeUpgradeAction as jest.Mock

function postRequest(headers?: Record<string, string>): Request {
  return new Request('http://localhost/api/upgrade_actions/actions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ actionId: 'cart.register-sweeper-schedules' }),
  })
}

const action = { id: 'cart.register-sweeper-schedules', version: '0.9.1', successKey: 'cart.success' }

describe('the upgrade actions API', () => {
  it.each(['GET', 'POST'] as const)('requires the Configs permission for %s', (method) => {
    expect(metadata[method]).toEqual({ requireAuth: true, requireFeatures: ['configs.manage'] })
  })
})

describe('POST /api/upgrade_actions/actions', () => {
  beforeEach(() => {
    jest.mocked(getTelemetryRuntime).mockReset()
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

  it('passes the request scope to the runner', async () => {
    executeMock.mockResolvedValueOnce({ action, status: 'completed' })
    const response = await POST(postRequest())
    expect(response.status).toBe(200)
    expect(executeMock).toHaveBeenLastCalledWith(expect.anything(), {
      actionId: 'cart.register-sweeper-schedules',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      version: '1.0.0',
    })
  })
})
