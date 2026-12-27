/** @jest-environment node */

const mockGetCustomerAuthFromRequest = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockGetActiveFormVersionByKey = jest.fn()
const mockReportError = jest.fn()
const mockLoggerError = jest.fn()
const mockLoggerWarn = jest.fn()
const mockResolveTranslations = jest.fn(async () => ({
  translate: (_key: string, fallback?: string) => fallback ?? _key,
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => ({
  getCustomerAuthFromRequest: (...args: unknown[]) => mockGetCustomerAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: (...args: unknown[]) => mockResolveTranslations(...args),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: (...args: unknown[]) => mockLoggerWarn(...args),
    error: (...args: unknown[]) => mockLoggerError(...args),
    child: function child() { return this },
  }),
}))

import { NextRequest } from 'next/server'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { GET } from '../route'
import { SubmissionServiceError } from '../../../../../services/submission-service'
import { FormCompilationError } from '../../../../../services/form-version-compiler'

function makeRequest(): NextRequest {
  return new NextRequest('http://localhost/api/forms/by-key/intake/active')
}

describe('GET /api/forms/by-key/[key]/active', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetCustomerAuthFromRequest.mockResolvedValue({
      sub: 'customer-1',
      tenantId: '11111111-1111-4111-8111-111111111111',
      orgId: '22222222-2222-4222-8222-222222222222',
      resolvedFeatures: [],
    })
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (token: string) => {
        if (token === 'formsSubmissionService') {
          return { getActiveFormVersionByKey: mockGetActiveFormVersionByKey }
        }
        throw new Error(`Unexpected token: ${token}`)
      },
    })
  })

  it('masks unexpected errors with a fixed translated message while logging and reporting', async () => {
    const marker = 'INTERNAL_MARKER_FORMS_ACTIVE_13957_pg_relation'
    const unexpectedError = new Error(`relation "forms_secret" failed: ${marker}`)
    mockGetActiveFormVersionByKey.mockRejectedValueOnce(unexpectedError)

    const response = await GET(makeRequest(), { params: { key: 'intake' } })
    const body = await response.json()

    expect(response.status).toBe(500)
    expect(body).toEqual({
      error: 'INTERNAL_ERROR',
      message: 'Something went wrong. Please try again.',
    })
    expect(JSON.stringify(body)).not.toContain(marker)
    expect(mockLoggerError).toHaveBeenCalledWith('Failed to load active form version', { err: unexpectedError })
    expect(mockReportError).toHaveBeenCalledWith(unexpectedError, {
      module: 'forms',
      code: 'forms.active_form_load_failed',
    })
  })

  it('preserves known SubmissionServiceError status and message', async () => {
    mockGetActiveFormVersionByKey.mockRejectedValueOnce(
      new SubmissionServiceError('NOT_FOUND', 'Form not found.', 404),
    )

    const response = await GET(makeRequest(), { params: { key: 'missing' } })
    const body = await response.json()

    expect(response.status).toBe(404)
    expect(body).toEqual({ error: 'NOT_FOUND', message: 'Form not found.', details: null })
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('preserves known FormCompilationError as 422', async () => {
    mockGetActiveFormVersionByKey.mockRejectedValueOnce(
      new FormCompilationError('INVALID_SCHEMA_SHAPE', 'Unsupported schema keyword', ['properties']),
    )

    const response = await GET(makeRequest(), { params: { key: 'broken' } })
    const body = await response.json()

    expect(response.status).toBe(422)
    expect(body).toEqual({
      error: 'INVALID_FORM_SCHEMA',
      code: 'INVALID_SCHEMA_SHAPE',
      message: 'Unsupported schema keyword',
    })
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('preserves EncryptionUnavailableError as 503 with Retry-After', async () => {
    mockGetActiveFormVersionByKey.mockRejectedValueOnce(new EncryptionUnavailableError({ retryAfterSeconds: 5 }))

    const response = await GET(makeRequest(), { params: { key: 'intake' } })

    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('5')
    await expect(response.json()).resolves.toMatchObject({ code: 'ENCRYPTION_UNAVAILABLE' })
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('reports translation recovery failures independently while preserving the masked 500 response', async () => {
    const unexpectedError = new Error('unexpected db failure')
    const translationError = new Error('i18n failed')
    mockGetActiveFormVersionByKey.mockRejectedValueOnce(unexpectedError)
    mockResolveTranslations.mockRejectedValueOnce(translationError)

    const response = await GET(makeRequest(), { params: { key: 'intake' } })
    const body = await response.json()

    expect(response.status).toBe(500)
    expect(body).toEqual({
      error: 'INTERNAL_ERROR',
      message: 'Something went wrong. Please try again.',
    })
    expect(mockReportError).toHaveBeenCalledTimes(2)
    expect(mockReportError).toHaveBeenNthCalledWith(1, unexpectedError, {
      module: 'forms',
      code: 'forms.active_form_load_failed',
    })
    expect(mockReportError).toHaveBeenNthCalledWith(2, translationError, {
      module: 'forms',
      code: 'forms.active_form_error_translation_failed',
    })
  })
})
