const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'

const getValueMock = jest.fn()

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'moduleConfigService') return { getValue: (...args: unknown[]) => getValueMock(...args) }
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
}))

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { locales as defaultLocales } from '@open-mercato/shared/lib/i18n/config'
import { clearRegisteredLocales, registerLocales, restrictLocales } from '@open-mercato/shared/lib/i18n/locale-registry'
import { resolveTranslationsRouteContext } from '@open-mercato/core/modules/translations/api/context'
import GET from '../locales'

const makeRequest = () =>
  new Request('http://localhost/api/translations/locales', {
    method: 'GET',
  })

describe('translations locales route scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    getValueMock.mockResolvedValue(['en', 'pl'])
  })

  it('reads supported locales from the caller tenant with global fallback defaults', async () => {
    const response = await GET(makeRequest())

    expect(response.status).toBe(200)
    expect(getValueMock).toHaveBeenCalledWith(
      'translations',
      'supported_locales',
      expect.objectContaining({
        defaultValue: expect.any(Array),
        scope: { tenantId },
      }),
    )
    await expect(response.json()).resolves.toEqual({
      locales: ['en', 'pl'],
      servable: ['en', 'pl', 'es', 'de', 'ko'],
    })
  })

  it('reports which locales the app can actually serve its own UI in', async () => {
    // The stored selection accepts any ISO 639-1 code, but the UI can only be
    // rendered in a locale the app ships (or registered) a dictionary for. The
    // settings screen needs both sets to say which of the two an added code
    // affects (UX finding 2).
    getValueMock.mockResolvedValue(['en', 'fr'])

    const response = await GET(makeRequest())
    const body = await response.json() as { locales: string[]; servable: string[] }

    expect(body.locales).toEqual(['en', 'fr'])
    expect(body.servable).not.toContain('fr')
  })

  it('returns the default locales when the configs module is disabled', async () => {
    container.resolve.mockImplementationOnce((name: string) => {
      throw new Error(`[internal] Could not resolve '${name}'`)
    })

    const response = await GET(makeRequest())

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      locales: [...defaultLocales],
      servable: ['en', 'pl', 'es', 'de', 'ko'],
    })
    expect(getValueMock).not.toHaveBeenCalled()
  })

  describe('with an app locale allow-list', () => {
    afterEach(() => {
      restrictLocales(null)
      clearRegisteredLocales()
    })

    it('reports only the locales the app still serves', async () => {
      restrictLocales(['en', 'pl'])

      const response = await GET(makeRequest())
      const body = await response.json() as { locales: string[]; servable: string[] }

      expect(body.servable).toEqual(['en', 'pl'])
    })

    it('defaults the stored selection to the narrowed set', async () => {
      restrictLocales(['en', 'pl'])

      await GET(makeRequest())

      expect(getValueMock).toHaveBeenCalledWith(
        'translations',
        'supported_locales',
        expect.objectContaining({ defaultValue: ['en', 'pl'] }),
      )
    })

    it('returns the narrowed set when the configs module is disabled', async () => {
      restrictLocales(['en', 'de'])
      container.resolve.mockImplementationOnce((name: string) => {
        throw new Error(`[internal] Could not resolve '${name}'`)
      })

      const response = await GET(makeRequest())

      await expect(response.json()).resolves.toEqual({ locales: ['en', 'de'], servable: ['en', 'de'] })
    })

    it('keeps app-registered locales out of the default selection, as before', async () => {
      registerLocales(['cs'])

      await GET(makeRequest())

      expect(getValueMock).toHaveBeenCalledWith(
        'translations',
        'supported_locales',
        expect.objectContaining({ defaultValue: [...defaultLocales] }),
      )
    })
  })

  it('requests tenant-wide scope and preserves Set-Cookie headers on 422 selectionRejected', async () => {
    const req = makeRequest()
    await GET(req)
    expect(resolveTranslationsRouteContext).toHaveBeenCalledWith(req, { allowAllOrganizations: true })

    jest.mocked(resolveTranslationsRouteContext).mockRejectedValueOnce(
      new CrudHttpError(
        422,
        { error: 'Invalid selection', code: 'organization_selection_invalid' },
        { headers: { 'set-cookie': 'om_selected_org=; Path=/; Max-Age=0; SameSite=Lax' } },
      ),
    )

    const response = await GET(makeRequest())
    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(response.headers.get('set-cookie')).toContain('om_selected_org=;')
  })
})
