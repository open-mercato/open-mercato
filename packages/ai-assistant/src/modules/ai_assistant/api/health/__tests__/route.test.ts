import { NextRequest } from 'next/server'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { handleOpenCodeHealth } from '../../../lib/opencode-handlers'
import { GET } from '../route'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => {
    const { createFallbackTranslator } = jest.requireActual('@open-mercato/shared/lib/i18n/translate')
    return { translate: createFallbackTranslator(jest.requireActual('../../../i18n/en.json')) }
  },
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: 'staff' })),
}))

jest.mock('../../../lib/opencode-handlers', () => ({
  handleOpenCodeHealth: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  getTelemetryRuntime: jest.fn(),
}))

it('keeps the health error envelope and reports a synthetic failure', async () => {
  const error = new Error('Synthetic health check diagnostic')
  const reportError = jest.fn()
  jest.mocked(handleOpenCodeHealth).mockRejectedValueOnce(error)
  jest.mocked(getTelemetryRuntime).mockReturnValueOnce({ reportError } as ReturnType<typeof getTelemetryRuntime>)
  const request = new NextRequest('https://app.example.test/api/ai_assistant/health', {
    headers: { 'x-request-id': 'health-check' },
  })

  const response = await GET(request)

  expect(response.status).toBe(500)
  expect(response.headers.get('x-request-id')).toBe('health-check')
  expect(await response.json()).toEqual({
    error: 'Failed to check health',
    message: 'Internal server error',
    requestId: 'health-check',
  })
  expect(reportError).toHaveBeenCalledTimes(1)
  expect(reportError).toHaveBeenCalledWith(error, {
    module: 'ai_assistant',
    code: 'ai_assistant.health_failed',
    attributes: { requestId: 'health-check' },
  })
})
