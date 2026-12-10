import type { Locale } from '@open-mercato/shared/lib/i18n/config'
import type { Module } from '@open-mercato/shared/modules/registry'

const loadI18nModulesMock = jest.fn<Promise<Module[]>, [string]>()
const registerModulesMock = jest.fn()
const loadBaseDictionaryMock = jest.fn<Promise<Record<string, unknown>>, [Locale]>()
const restrictLocalesMock = jest.fn()
let createAppDictionaryLoader: typeof import('../register-dictionary-loader').createAppDictionaryLoader

describe('register-dictionary-loader', () => {
  beforeEach(async () => {
    jest.resetModules()
    registerModulesMock.mockReset()
    restrictLocalesMock.mockReset()
    loadI18nModulesMock.mockReset()
    loadBaseDictionaryMock.mockReset()
    loadBaseDictionaryMock.mockImplementation(async (locale) => ({ locale }))
    jest.doMock('@open-mercato/shared/lib/i18n/server', () => ({
      registerAppDictionaryLoader: jest.fn(),
      restrictLocales: restrictLocalesMock,
    }))

    ;({ createAppDictionaryLoader } = await import('../register-dictionary-loader'))
  })

  function testLoader() {
    return createAppDictionaryLoader({
      loadLocaleModules: loadI18nModulesMock,
      loadBaseDictionary: loadBaseDictionaryMock,
      registerLocaleModules: registerModulesMock,
    })
  }

  it('loads only the requested locale shard and registers its module translations', async () => {
    loadI18nModulesMock.mockResolvedValueOnce([
      { id: 'first', translations: { pl: { addTitle: 'Pierwszy', nested: { first: 'jeden' } } } },
      { id: 'second', translations: { pl: { addTitle: 'Drugi', nested: { second: 'dwa' } } } },
    ] as Module[])

    loadBaseDictionaryMock.mockResolvedValueOnce({ addTitle: 'Add', 'api.errors.notFound': 'Nie znaleziono' })
    const dictionary = await testLoader()('pl')

    expect(loadI18nModulesMock).toHaveBeenCalledWith('pl')
    expect(loadI18nModulesMock).toHaveBeenCalledTimes(1)
    expect(dictionary.addTitle).toBe('Add')
    expect(dictionary['api.errors.notFound']).toBe('Nie znaleziono')
    expect(registerModulesMock).toHaveBeenCalledWith([
      { id: 'first', translations: { pl: { addTitle: 'Pierwszy', nested: { first: 'jeden' } } } },
      { id: 'second', translations: { pl: { addTitle: 'Drugi', nested: { second: 'dwa' } } } },
    ])
  })

  it('registers each requested locale shard independently', async () => {
    loadI18nModulesMock
      .mockResolvedValueOnce([
        { id: 'customers', translations: { pl: { customers: { title: 'Klienci' } } } },
      ] as Module[])
      .mockResolvedValueOnce([
        { id: 'customers', translations: { en: { customers: { title: 'Customers' } } } },
      ] as Module[])

    const loader = testLoader()
    await loader('pl')
    await loader('en')

    expect(registerModulesMock).toHaveBeenNthCalledWith(1, [
      { id: 'customers', translations: { pl: { customers: { title: 'Klienci' } } } },
    ])
    expect(registerModulesMock).toHaveBeenNthCalledWith(2, [
      { id: 'customers', translations: { en: { customers: { title: 'Customers' } } } },
    ])
  })

  it('does not replace the runtime module registry when a locale has no module translations', async () => {
    loadI18nModulesMock.mockResolvedValueOnce([])

    loadBaseDictionaryMock.mockResolvedValueOnce({ 'api.errors.notFound': 'Nicht gefunden' })
    const dictionary = await testLoader()('de')

    expect(dictionary['api.errors.notFound']).toBe('Nicht gefunden')
    expect(registerModulesMock).not.toHaveBeenCalled()
  })

  describe('integration locale allow-list', () => {
    const originalEnv = { ...process.env }

    afterEach(() => {
      process.env = { ...originalEnv }
    })

    async function loadModuleWith(env: Record<string, string | undefined>) {
      jest.resetModules()
      process.env = { ...originalEnv, ...env }
      jest.doMock('@open-mercato/shared/lib/i18n/server', () => ({
        registerAppDictionaryLoader: jest.fn(),
        restrictLocales: restrictLocalesMock,
      }))
      return import('../register-dictionary-loader')
    }

    it('narrows the served locales when the integration runtime asks for it', async () => {
      await loadModuleWith({ OM_INTEGRATION_TEST: 'true', OM_INTEGRATION_RESTRICT_LOCALES: ' en, pl ' })

      expect(restrictLocalesMock).toHaveBeenCalledWith(['en', 'pl'])
    })

    it('ignores the allow-list outside the integration runtime', async () => {
      await loadModuleWith({ OM_INTEGRATION_TEST: undefined, OM_INTEGRATION_RESTRICT_LOCALES: 'en,pl' })

      expect(restrictLocalesMock).not.toHaveBeenCalled()
    })

    it('leaves the locale set alone when no allow-list is given', async () => {
      const loaded = await loadModuleWith({ OM_INTEGRATION_TEST: 'true', OM_INTEGRATION_RESTRICT_LOCALES: ' , ' })

      expect(restrictLocalesMock).not.toHaveBeenCalled()
      expect(loaded.resolveIntegrationLocaleAllowList({ OM_INTEGRATION_TEST: 'false', OM_INTEGRATION_RESTRICT_LOCALES: 'en' })).toBeNull()
    })
  })
})
