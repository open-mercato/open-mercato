/** @jest-environment node */

import { describe, expect, it, jest, beforeEach } from '@jest/globals'
import type { NextRequest } from 'next/server'

const mockLogger = {
  warn: jest.fn(),
  error: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
  child: (): unknown => mockLogger,
}
const mockReportError = jest.fn()
const mockResolveTranslations = jest.fn(async () => ({
  translate: (key: string, fallback?: string) =>
    key === 'forms.errors.internal' ? 'Something went wrong. Please try again.' : (fallback ?? key),
}))
const mockCreateRequestContainer = jest.fn()
const mockEnforcePublicRateLimit = jest.fn(async () => null)

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => mockLogger,
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: () => mockResolveTranslations(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('../public/rate-limit', () => ({
  buildPublicRateLimitKey: jest.fn((ns: string, slug: string) => `${ns}:${slug}`),
  enforcePublicRateLimit: (...args: unknown[]) => mockEnforcePublicRateLimit(...args),
}))

import { mapDistributionError, mapSubmissionError } from '../runtime-helpers'
import { GET as getPublicDistribution } from '../public/distributions/[slug]/route'
import { GET as getEmbedPolicy } from '../public/distributions/[slug]/embed-policy/route'
import { DistributionService, DistributionServiceError } from '../../services/distribution-service'

describe('forms runtime error redaction and public slug validation (#13973)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockResolveTranslations.mockResolvedValue({
      translate: (key: string, fallback?: string) =>
        key === 'forms.errors.internal' ? 'Something went wrong. Please try again.' : (fallback ?? key),
    })
    mockEnforcePublicRateLimit.mockResolvedValue(null)
  })

  it('redacts unknown database driver messages in mapSubmissionError, logs, and reports to telemetry', async () => {
    const dbError = new Error('invalid message format')
    const response = await mapSubmissionError(dbError)

    expect(response.status).toBe(500)
    const body = await response.json()
    expect(body).toEqual({
      error: 'INTERNAL_ERROR',
      message: 'Something went wrong. Please try again.',
    })
    expect(JSON.stringify(body)).not.toContain('invalid message format')
    expect(mockLogger.error).toHaveBeenCalledWith('Forms runtime request failed', { err: dbError })
    expect(mockReportError).toHaveBeenCalledWith(dbError, {
      module: 'forms',
      code: 'forms.runtime_error',
    })
  })

  it('redacts unknown errors routed through mapDistributionError and tolerates telemetry or i18n failures', async () => {
    const dbError = new Error('ERROR: syntax error at or near "\\0"')
    mockReportError.mockImplementationOnce(() => {
      throw new Error('telemetry offline')
    })
    mockResolveTranslations.mockRejectedValueOnce(new Error('i18n offline'))

    const response = await mapDistributionError(dbError)

    expect(response.status).toBe(500)
    const body = await response.json()
    expect(body).toEqual({
      error: 'INTERNAL_ERROR',
      message: 'Something went wrong. Please try again.',
    })
    expect(JSON.stringify(body)).not.toContain('syntax error')
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Forms runtime telemetry reporting failed',
      expect.objectContaining({ err: expect.any(Error) }),
    )
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Forms internal error translation failed',
      expect.objectContaining({ err: expect.any(Error) }),
    )
  })

  it('catches and redacts unexpected errors in embed-policy route', async () => {
    mockCreateRequestContainer.mockRejectedValueOnce(new Error('invalid message format'))

    const response = await getEmbedPolicy(
      new Request('http://localhost/api/forms/public/distributions/valid-slug/embed-policy') as NextRequest,
      { params: Promise.resolve({ slug: 'valid-slug' }) },
    )

    expect(response.status).toBe(500)
    const body = await response.json()
    expect(body).toEqual({
      error: 'INTERNAL_ERROR',
      message: 'Something went wrong. Please try again.',
    })
    expect(JSON.stringify(body)).not.toContain('invalid message format')
  })

  it.each(['\0', 'bad\0slug', 'has space', 'a'.repeat(201)])(
    'returns 404 before querying the database for malformed public distribution slug %j',
    async (slug) => {
      const response = await getPublicDistribution(
        new Request('http://localhost/api/forms/public/distributions/%00') as NextRequest,
        { params: Promise.resolve({ slug }) },
      )

      expect(response.status).toBe(404)
      const body = await response.json()
      expect(body).toEqual({ error: 'NOT_FOUND', message: 'Distribution not found.' })
      expect(mockEnforcePublicRateLimit).toHaveBeenCalledTimes(1)
      expect(mockCreateRequestContainer).not.toHaveBeenCalled()
    },
  )

  it('fails closed without querying the database for malformed embed-policy slug', async () => {
    const response = await getEmbedPolicy(
      new Request('http://localhost/api/forms/public/distributions/%00/embed-policy') as NextRequest,
      { params: Promise.resolve({ slug: '\0' }) },
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      frame_ancestors: "frame-ancestors 'none'",
      embeddable: false,
    })
    expect(mockCreateRequestContainer).not.toHaveBeenCalled()
  })

  it('rejects malformed slugs inside DistributionService before calling em.findOne', async () => {
    const findOne = jest.fn()
    const service = new DistributionService({
      emFactory: () => ({ findOne }) as never,
      submissionService: {} as never,
      emitEvent: jest.fn(),
    })

    await expect(service.resolveBySlug('\0')).rejects.toBeInstanceOf(DistributionServiceError)
    await expect(service.getEmbedPolicyBySlug('\0')).resolves.toEqual({
      frameAncestors: "frame-ancestors 'none'",
      embeddable: false,
    })
    expect(findOne).not.toHaveBeenCalled()
  })
})
