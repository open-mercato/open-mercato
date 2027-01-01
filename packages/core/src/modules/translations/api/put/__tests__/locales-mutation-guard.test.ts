const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'

const mutationGuard = { validateMutation: jest.fn(), afterMutationSuccess: jest.fn() }
const setValueMock = jest.fn()
const translateMock = jest.fn((key: string, fallback?: string) => fallback ?? key)

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'crudMutationGuardService') return mutationGuard
    if (name === 'moduleConfigService') return { setValue: (...args: unknown[]) => setValueMock(...args) }
    if (name === 'rbacService') {
      return { resolveFeatureOrganizationAccess: async () => ({ unrestricted: true, filterOrganizationIds: () => [] }) }
    }
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

const context = {
  container,
  auth: { tenantId, sub: userId },
  organizationId,
  tenantId,
}

jest.mock('@open-mercato/core/modules/translations/api/context', () => ({
  resolveTranslationsRouteContext: jest.fn(async () => context),
  requireTranslationFeatures: jest.fn(async () => undefined),
  resolveTranslationsActorId: jest.fn(() => userId),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    locale: 'en',
    t: (key: string, fallback?: string) => fallback ?? key,
    translate: (key: string, fallback?: string) => translateMock(key, fallback),
  })),
}))

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslationsRouteContext } from '@open-mercato/core/modules/translations/api/context'
import PUT from '../locales'

const makeRequest = () =>
  new Request('http://localhost/api/translations/locales', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ locales: ['en', 'fr'] }),
  })

describe('translations locales route mutation guard', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mutationGuard.validateMutation.mockResolvedValue({ ok: true, shouldRunAfterSuccess: true, metadata: { token: 'guard' } })
    mutationGuard.afterMutationSuccess.mockResolvedValue(undefined)
    setValueMock.mockResolvedValue(undefined)
  })

  it('runs the mutation guard and after-success hook when updating supported locales', async () => {
    const response = await PUT(makeRequest())

    expect(response.status).toBe(200)
    expect(mutationGuard.validateMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        organizationId,
        userId,
        resourceKind: 'translations.locales',
        operation: 'custom',
        requestMethod: 'PUT',
      }),
    )
    expect(setValueMock).toHaveBeenCalledWith(
      'translations',
      'supported_locales',
      ['en', 'fr'],
      { tenantId },
    )
    expect(mutationGuard.afterMutationSuccess).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceKind: 'translations.locales',
        operation: 'custom',
        metadata: { token: 'guard' },
      }),
    )
  })

  it('aborts the locale update before persisting when the guard blocks the write', async () => {
    mutationGuard.validateMutation.mockResolvedValue({ ok: false, status: 409, body: { error: 'Conflict' } })

    const response = await PUT(makeRequest())

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({ error: 'Conflict' })
    expect(setValueMock).not.toHaveBeenCalled()
    expect(mutationGuard.afterMutationSuccess).not.toHaveBeenCalled()
  })

  it('answers 503 without running the guard or persisting when the configs module is disabled', async () => {
    container.resolve.mockImplementationOnce((name: string) => {
      throw new Error(`[internal] Could not resolve '${name}'`)
    })

    const response = await PUT(makeRequest())

    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toEqual({ error: 'Settings storage unavailable' })
    expect(translateMock).toHaveBeenCalledWith('translations.locales.errors.storageUnavailable', expect.any(String))
    expect(mutationGuard.validateMutation).not.toHaveBeenCalled()
    expect(setValueMock).not.toHaveBeenCalled()
    expect(mutationGuard.afterMutationSuccess).not.toHaveBeenCalled()
  })

  it('still rejects an invalid body with 400 before checking settings storage', async () => {
    const response = await PUT(new Request('http://localhost/api/translations/locales', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ locales: [] }),
    }))

    expect(response.status).toBe(400)
    expect(container.resolve).not.toHaveBeenCalled()
    expect(mutationGuard.validateMutation).not.toHaveBeenCalled()
  })

  it('requests tenant-wide scope and returns 422 without clearing cookie on selectionRejected', async () => {
    const req = makeRequest()
    await PUT(req)
    expect(resolveTranslationsRouteContext).toHaveBeenCalledWith(req, { allowAllOrganizations: true })

    jest.mocked(resolveTranslationsRouteContext).mockRejectedValueOnce(
      new CrudHttpError(422, { error: 'Invalid selection', code: 'organization_selection_invalid' }),
    )

    const response = await PUT(makeRequest())
    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(response.headers.get('set-cookie')).toBeNull()
  })
})
