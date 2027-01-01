/** @jest-environment node */

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'

const resolveContainerService = jest.fn()
const container = { resolve: resolveContainerService }
const mockCreateRequestContainer = jest.fn(async () => container)
const mockLoggerError = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: () => mockCreateRequestContainer(),
}))

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => ({ error: (...args: unknown[]) => mockLoggerError(...args) }),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: 'user-1', tenantId, orgId: organizationId })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    selectedId: null,
    filterIds: [],
    allowedIds: [],
    tenantId,
  })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback: string) => fallback,
  })),
}))

import { GET } from '../route'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

describe('interaction conflict organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockCreateRequestContainer.mockImplementation(async () => container)
  })

  afterEach(() => {
    mockLoggerError.mockReset()
  })

  it('returns no conflicts for empty scope instead of querying auth.orgId', async () => {
    const response = await GET(new Request(
      'http://localhost/api/customers/interactions/conflicts?date=2026-10-04&startTime=09%3A00&duration=30',
    ))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      ok: true,
      result: { hasConflicts: false, conflicts: [] },
    })
    expect(resolveContainerService).not.toHaveBeenCalled()
  })

  it.each([
    ['date', 'startTime=09%3A00&duration=30'],
    ['duration', 'date=2026-10-04&startTime=09%3A00&duration=1441'],
  ])('returns a field-specific validation issue for invalid %s', async (field, params) => {
    const response = await GET(new Request(`http://localhost/api/customers/interactions/conflicts?${params}`))

    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toBe('Validation failed')
    expect(body.details).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: [field], message: expect.any(String) }),
    ]))
    expect(body.details.length).toBeGreaterThan(0)
    expect(mockLoggerError).not.toHaveBeenCalled()
  })

  it('preserves CrudHttpError responses and does not log them', async () => {
    const error = new CrudHttpError(418, { error: 'existing response' })
    mockCreateRequestContainer.mockImplementationOnce(async () => { throw error })

    const response = await GET(new Request(
      'http://localhost/api/customers/interactions/conflicts?date=2026-10-04&startTime=09%3A00&duration=30',
    ))

    expect(response.status).toBe(418)
    await expect(response.json()).resolves.toEqual({ error: 'existing response' })
    expect(mockLoggerError).not.toHaveBeenCalled()
  })

  it('logs unexpected errors and returns the existing 500 response', async () => {
    const error = new Error('unexpected failure')
    mockCreateRequestContainer.mockImplementationOnce(async () => { throw error })

    const response = await GET(new Request(
      'http://localhost/api/customers/interactions/conflicts?date=2026-10-04&startTime=09%3A00&duration=30',
    ))

    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({ error: 'Internal server error' })
    expect(mockLoggerError).toHaveBeenCalledWith('GET failed', {
      component: 'interactions/conflicts',
      err: error,
    })
  })
})
