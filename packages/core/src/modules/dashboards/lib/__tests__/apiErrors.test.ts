/**
 * @jest-environment node
 */
const reportTelemetryError = jest.fn()
const translate = jest.fn((key: string, fallback?: string) => (key === 'dashboards.errors.view_not_found' ? 'Widok nie istnieje' : fallback ?? key))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ reportTelemetryError: (...args: unknown[]) => reportTelemetryError(...args) }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ resolveTranslations: async () => ({ translate }) }))

import { dashboardsErrorResponse, reportDashboardsError } from '../apiErrors'

describe('dashboards API errors', () => {
  beforeEach(() => jest.clearAllMocks())

  it('answers with the translated message, the status and any extra fields', async () => {
    const response = await dashboardsErrorResponse('dashboards.errors.view_not_found', 'View not found', 404, { issues: [] })

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Widok nie istnieje', issues: [] })
    expect(translate).toHaveBeenCalledWith('dashboards.errors.view_not_found', 'View not found')
  })

  it('reports a handled error under the dashboards module with a stable code', () => {
    const error = new Error('model timeout')

    reportDashboardsError(error, 'compose.model_failed', { attempt: 1 })

    expect(reportTelemetryError).toHaveBeenCalledWith(error, { module: 'dashboards', code: 'dashboards.compose.model_failed', attributes: { attempt: 1 } })
  })
})
