import type { Dict } from '../context'

const warnMock = jest.fn()

jest.mock('../../logger', () => ({
  createLogger: () => ({
    child: () => ({ warn: (...args: unknown[]) => warnMock(...args) }),
  }),
}))

const cookieStore = { value: undefined as string | undefined }
const headerStore = { acceptLanguage: '' }

jest.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (name === 'locale' && cookieStore.value ? { value: cookieStore.value } : undefined),
  }),
  headers: async () => ({
    get: (name: string) => (name.toLowerCase() === 'accept-language' ? headerStore.acceptLanguage : null),
  }),
}))

import { locales } from '../config'
import { getCachedDictionary, setCachedDictionary } from '../dictionary-cache'
import { resolveSupportedLocale } from '../locale'
import {
  clearRegisteredLocales,
  getLocaleRestriction,
  getSupportedLocales,
  isSupportedLocale,
  registerLocales,
  registerSupportedLocalesResolver,
  resolveSupportedLocalesForRequest,
  restrictLocales,
} from '../locale-registry'
import { detectLocale, restrictLocales as restrictLocalesFromServer } from '../server'

const SHIPPED = ['en', 'pl', 'es', 'de', 'ko']

describe('restrictLocales', () => {
  beforeEach(() => {
    cookieStore.value = undefined
    headerStore.acceptLanguage = ''
    delete process.env.OM_FORCE_LOCALE
    warnMock.mockClear()
  })

  afterEach(() => {
    restrictLocales(null)
    clearRegisteredLocales()
    registerSupportedLocalesResolver(null)
  })

  describe('without a restriction (regression guard)', () => {
    it('serves exactly the shipped locales, as the very same `locales` instance', () => {
      expect(getLocaleRestriction()).toBeNull()
      expect(getSupportedLocales()).toEqual(SHIPPED)
      expect(getSupportedLocales()).toBe(locales)
    })

    it('returns to the `locales` instance once the restriction is lifted', () => {
      restrictLocales(['en', 'pl'])
      restrictLocales(null)

      expect(getSupportedLocales()).toBe(locales)
    })
  })

  describe('narrowing', () => {
    it('drops shipped locales outside the allow-list', () => {
      restrictLocales(['en', 'pl'])

      expect(getSupportedLocales()).toEqual(['en', 'pl'])
      expect(isSupportedLocale('de')).toBe(false)
      expect(isSupportedLocale('es')).toBe(false)
      expect(isSupportedLocale('ko')).toBe(false)
      expect(resolveSupportedLocale('de-AT')).toBeNull()
    })

    it('is re-exported from the server entry point next to `registerLocales`', () => {
      restrictLocalesFromServer(['en', 'de'])

      expect(getSupportedLocales()).toEqual(['en', 'de'])
    })

    it('always keeps the default locale', () => {
      restrictLocales(['pl', 'de'])

      expect(getSupportedLocales()).toEqual(['en', 'pl', 'de'])
    })

    it('serves only the default locale for an empty allow-list', () => {
      restrictLocales([])

      expect(getSupportedLocales()).toEqual(['en'])
    })

    it('keeps the platform ordering rather than the allow-list ordering', () => {
      restrictLocales(['ko', 'de', 'pl'])

      expect(getSupportedLocales()).toEqual(['en', 'pl', 'de', 'ko'])
    })

    it('replaces the previous allow-list instead of accumulating', () => {
      restrictLocales(['pl'])
      restrictLocales(['de'])

      expect(getSupportedLocales()).toEqual(['en', 'de'])
    })

    it('normalizes case, whitespace and underscores', () => {
      restrictLocales(['  PL ', 'pt_BR'])

      expect(getLocaleRestriction()).toEqual(['pl', 'pt-br'])
      expect(getSupportedLocales()).toEqual(['en', 'pl'])
    })
  })

  describe('unknown codes', () => {
    it('ignores a code that is not a language, with a warning, rather than throwing', () => {
      expect(() => restrictLocales(['pl', 'zzz', 'not-a-language', ''])).not.toThrow()

      expect(getLocaleRestriction()).toEqual(['pl'])
      expect(getSupportedLocales()).toEqual(['en', 'pl'])
      expect(warnMock).toHaveBeenCalledWith('Ignoring unknown locale code', { code: 'zzz' })
      expect(warnMock).toHaveBeenCalledWith('Ignoring unknown locale code', { code: 'not-a-language' })
    })

    it('lets a valid language the app does not serve pass without effect', () => {
      restrictLocales(['pl', 'fr'])

      expect(getSupportedLocales()).toEqual(['en', 'pl'])
      expect(warnMock).not.toHaveBeenCalled()
    })
  })

  describe('composition with registerLocales', () => {
    it('keeps a registered locale that is on the allow-list', () => {
      registerLocales(['cs', 'fr'])
      restrictLocales(['pl', 'cs'])

      expect(getSupportedLocales()).toEqual(['en', 'pl', 'cs'])
    })

    it('does not depend on call order', () => {
      restrictLocales(['pl', 'cs'])
      registerLocales(['cs', 'fr'])

      expect(getSupportedLocales()).toEqual(['en', 'pl', 'cs'])
    })

    it('does not register a locale by allowing it', () => {
      restrictLocales(['cs'])

      expect(isSupportedLocale('cs')).toBe(false)
    })
  })

  describe('memoization and dictionary cache', () => {
    it('keeps a stable array identity between mutations', () => {
      restrictLocales(['en', 'pl'])

      expect(getSupportedLocales()).toBe(getSupportedLocales())
    })

    it('changes identity when the allow-list changes', () => {
      restrictLocales(['en', 'pl'])
      const before = getSupportedLocales()

      restrictLocales(['en', 'de'])

      expect(getSupportedLocales()).not.toBe(before)
      expect(getSupportedLocales()).toEqual(['en', 'de'])
    })

    it('keeps the identity and the dictionary cache when the allow-list is unchanged', () => {
      restrictLocales(['pl', 'en'])
      const before = getSupportedLocales()
      const dict: Dict = { greeting: 'Hello' }
      setCachedDictionary('en', dict)

      restrictLocales(['en', 'PL'])

      expect(getSupportedLocales()).toBe(before)
      expect(getCachedDictionary('en')).toBe(dict)
    })

    it('invalidates the dictionary cache when the allow-list changes', () => {
      setCachedDictionary('en', { greeting: 'Hello' })

      restrictLocales(['en', 'pl'])

      expect(getCachedDictionary('en')).toBeUndefined()
    })
  })

  describe('detectLocale', () => {
    it('ignores a `locale` cookie outside the allow-list', async () => {
      restrictLocales(['en', 'pl'])
      cookieStore.value = 'de'

      await expect(detectLocale()).resolves.toBe('en')
    })

    it('ignores an Accept-Language outside the allow-list', async () => {
      restrictLocales(['en', 'pl'])
      headerStore.acceptLanguage = 'de'

      await expect(detectLocale()).resolves.toBe('en')
    })

    it('falls through to a lower-ranked header entry on the allow-list', async () => {
      restrictLocales(['en', 'pl'])
      headerStore.acceptLanguage = 'de-DE,de;q=0.9,pl;q=0.8'

      await expect(detectLocale()).resolves.toBe('pl')
    })

    it('still honours an allowed cookie', async () => {
      restrictLocales(['en', 'pl'])
      cookieStore.value = 'pl'
      headerStore.acceptLanguage = 'de'

      await expect(detectLocale()).resolves.toBe('pl')
    })

    it('does not let OM_FORCE_LOCALE pin a locale outside the allow-list', async () => {
      restrictLocales(['en', 'pl'])
      process.env.OM_FORCE_LOCALE = 'de'

      try {
        await expect(detectLocale()).resolves.toBe('en')
      } finally {
        delete process.env.OM_FORCE_LOCALE
      }
    })

    it('keeps accepting every shipped locale without a restriction', async () => {
      headerStore.acceptLanguage = 'de'

      await expect(detectLocale()).resolves.toBe('de')
    })
  })

  describe('tenant resolver', () => {
    it('intersects the tenant selection with the narrowed set', async () => {
      restrictLocales(['en', 'pl', 'de'])
      registerSupportedLocalesResolver(async () => ['pl', 'es'])

      await expect(resolveSupportedLocalesForRequest()).resolves.toEqual(['en', 'pl'])
    })

    it('falls back to the narrowed set, not the shipped one, when the tenant selection matches nothing', async () => {
      restrictLocales(['en', 'pl'])
      registerSupportedLocalesResolver(async () => ['es', 'ko'])

      await expect(resolveSupportedLocalesForRequest()).resolves.toEqual(['en', 'pl'])
    })

    it('serves the narrowed set when no tenant selection is stored', async () => {
      restrictLocales(['en', 'pl'])
      registerSupportedLocalesResolver(async () => null)

      await expect(resolveSupportedLocalesForRequest()).resolves.toEqual(['en', 'pl'])
    })
  })
})
