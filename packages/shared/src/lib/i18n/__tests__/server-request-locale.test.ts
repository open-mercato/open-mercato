import { detectLocale, registerModules, resolveTranslations, withRequestLocale } from '../server'

describe('request locale outside Next.js', () => {
  beforeAll(() => {
    registerModules([{
      id: 'locale_test',
      translations: {
        en: { 'locale_test.status': 'Open' },
        de: { 'locale_test.status': 'Offen' },
        pl: { 'locale_test.status': 'Otwarte' },
      },
    }])
  })

  beforeEach(() => {
    jest.replaceProperty(process, 'env', { ...process.env })
    delete process.env.OM_FORCE_LOCALE
  })
  afterEach(() => { jest.restoreAllMocks() })

  it('keeps concurrent requests isolated through async handlers and restores the default', async () => {
    const translateAfterYield = async () => {
      await Promise.resolve()
      const { locale, translate } = await resolveTranslations()
      return [locale, translate('locale_test.status', 'Unknown')]
    }
    const result = await Promise.all([
      withRequestLocale('pl', translateAfterYield),
      withRequestLocale('de', translateAfterYield),
      translateAfterYield(),
    ])
    expect(result).toEqual([['pl', 'Otwarte'], ['de', 'Offen'], ['en', 'Open']])
    expect(await detectLocale()).toBe('en')
  })

  it('restores the outer locale after a nested call fails', async () => {
    await withRequestLocale('de', async () => {
      await expect(withRequestLocale('pl', async () => {
        expect(await detectLocale()).toBe('pl')
        throw new Error('test interruption')
      })).rejects.toThrow('test interruption')
      expect(await detectLocale()).toBe('de')
    })
    expect(await detectLocale()).toBe('en')
  })

  it('honors the supported set and the server override', async () => {
    await withRequestLocale('pl', async () => {
      expect(await detectLocale({ supportedLocales: ['de'] })).toBe('de')
      process.env.OM_FORCE_LOCALE = 'en'
      expect(await detectLocale()).toBe('en')
    })
  })
})
