const mockGetAuthFromRequest = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockTranslate = jest.fn()
const mockSearchError = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: () => mockGetAuthFromRequest(),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: () => mockCreateRequestContainer(),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ t: mockTranslate }),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  getTelemetryRuntime: jest.fn(),
}))
jest.mock('../../../../lib/debug', () => ({
  searchError: mockSearchError,
}))

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { POST } from '../settings/global-search/route'

beforeEach(() => {
  jest.clearAllMocks()
})

test('reports unexpected save failures and returns only the localized internal error with requestId', async () => {
  const saveFailure = new Error('[internal] Mock settings storage failure')
  const setValue = jest.fn().mockRejectedValue(saveFailure)
  const dispose = jest.fn()
  const reportError = jest.fn()
  jest.mocked(getTelemetryRuntime).mockReturnValueOnce({ reportError } as ReturnType<typeof getTelemetryRuntime>)
  mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1' })
  mockCreateRequestContainer.mockResolvedValue({
    resolve: (name: string) => name === 'rbacService'
      ? { resolveFeatureOrganizationAccess: async () => ({ unrestricted: true, filterOrganizationIds: () => [] }) }
      : { setValue },
    dispose,
  })
  mockTranslate.mockReturnValue('Wewnętrzny błąd serwera')

  const response = await POST(new Request('http://localhost/api/search/settings/global-search', {
    method: 'POST',
    headers: { 'x-request-id': 'global-search-err-1' },
    body: JSON.stringify({ enabledStrategies: ['tokens'] }),
  }))

  expect(response.status).toBe(500)
  expect(response.headers.get('x-request-id')).toBe('global-search-err-1')
  expect(await response.json()).toEqual({ error: 'Wewnętrzny błąd serwera', requestId: 'global-search-err-1' })
  expect(mockTranslate).toHaveBeenCalledWith('api.errors.internal', 'Internal server error')
  expect(setValue).toHaveBeenCalledWith('search', 'global_search_strategies', ['tokens'], { tenantId: 'tenant-1' })
  expect(mockSearchError).toHaveBeenCalledWith(
    'search.global_search_settings.update',
    'Failed to save global search settings',
  )
  expect(reportError).toHaveBeenCalledWith(saveFailure, {
    module: 'search',
    code: 'search.global_search_settings_save_failed',
    attributes: { requestId: 'global-search-err-1' },
  })
  expect(dispose).toHaveBeenCalledTimes(1)
})

test('preserves CrudHttpError responses such as optimistic lock conflicts', async () => {
  const setValue = jest.fn().mockRejectedValue(new CrudHttpError(409, { error: 'Conflict', code: 'optimistic_lock_conflict' }))
  const dispose = jest.fn()
  mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1' })
  mockCreateRequestContainer.mockResolvedValue({
    resolve: (name: string) => name === 'rbacService'
      ? { resolveFeatureOrganizationAccess: async () => ({ unrestricted: true, filterOrganizationIds: () => [] }) }
      : { setValue },
    dispose,
  })

  const response = await POST(new Request('http://localhost/api/search/settings/global-search', {
    method: 'POST',
    body: JSON.stringify({ enabledStrategies: ['tokens'] }),
  }))

  expect(response.status).toBe(409)
  expect(await response.json()).toEqual({ error: 'Conflict', code: 'optimistic_lock_conflict' })
  expect(mockSearchError).not.toHaveBeenCalled()
  expect(dispose).toHaveBeenCalledTimes(1)
})
