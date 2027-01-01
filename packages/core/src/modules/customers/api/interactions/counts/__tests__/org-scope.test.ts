/** @jest-environment node */

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const entityId = '33333333-3333-4333-8333-333333333333'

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
  getAuthFromRequest: jest.fn(async () => ({
    sub: 'user-1',
    tenantId,
    orgId: organizationId,
  })),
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

describe('interaction counts organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockCreateRequestContainer.mockImplementation(async () => container)
  })

  afterEach(() => {
    mockLoggerError.mockReset()
  })

  it('returns zero counts without querying when resolved scope is empty and auth.orgId is set', async () => {
    const response = await GET(
      new Request(`http://localhost/api/customers/interactions/counts?entityId=${entityId}`),
    )

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      ok: true,
      result: { call: 0, email: 0, meeting: 0, note: 0, task: 0, total: 0 },
    })
    expect(resolveContainerService).not.toHaveBeenCalled()
  })

  it.each([
    ['missing entityId', ''],
    ['invalid entityId', '?entityId=not-a-uuid'],
  ])('returns a field-specific validation issue for %s', async (_caseName, query) => {
    const response = await GET(new Request(
      `http://localhost/api/customers/interactions/counts${query}`,
    ))

    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toBe('Validation failed')
    expect(body.details).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: ['entityId'], message: expect.any(String) }),
    ]))
    expect(body.details.length).toBeGreaterThan(0)
    expect(mockLoggerError).not.toHaveBeenCalled()
  })

  it('preserves CrudHttpError responses and does not log them', async () => {
    const error = new CrudHttpError(418, { error: 'existing response' })
    mockCreateRequestContainer.mockImplementationOnce(async () => { throw error })

    const response = await GET(new Request(
      `http://localhost/api/customers/interactions/counts?entityId=${entityId}`,
    ))

    expect(response.status).toBe(418)
    await expect(response.json()).resolves.toEqual({ error: 'existing response' })
    expect(mockLoggerError).not.toHaveBeenCalled()
  })

  it('logs unexpected errors and returns the existing 500 response', async () => {
    const error = new Error('unexpected failure')
    mockCreateRequestContainer.mockImplementationOnce(async () => { throw error })

    const response = await GET(new Request(
      `http://localhost/api/customers/interactions/counts?entityId=${entityId}`,
    ))

    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({ error: 'Internal server error' })
    expect(mockLoggerError).toHaveBeenCalledWith('GET failed', {
      component: 'interactions/counts',
      err: error,
    })
  })
})
