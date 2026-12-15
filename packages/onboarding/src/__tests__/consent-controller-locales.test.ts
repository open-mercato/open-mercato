import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import de from '../modules/onboarding/i18n/de.json'
import en from '../modules/onboarding/i18n/en.json'
import es from '../modules/onboarding/i18n/es.json'
import ko from '../modules/onboarding/i18n/ko.json'
import pl from '../modules/onboarding/i18n/pl.json'

type LocaleMessages = Record<string, string>

const locales: Record<string, LocaleMessages> = {
  de: de as LocaleMessages,
  en: en as LocaleMessages,
  es: es as LocaleMessages,
  ko: ko as LocaleMessages,
  pl: pl as LocaleMessages,
}

const consentKeys = ['onboarding.form.marketingLabel', 'demoFeedback.form.marketingLabel']
const forbiddenVendorMarkers = [
  'Open Mercato sp. z o.o.',
  '오픈 메르카토 sp. z o.o.',
  'CT Tornado',
  'catchthetornado',
  '0001253104',
  'PL8982336029',
  '545230330',
  'Wyspa Słodowa',
  '80,000.00',
  '80.000,00',
  '80 000,00',
]

describe('marketing consent neutral defaults across all shipped locales', () => {
  for (const [locale, messages] of Object.entries(locales)) {
    describe(locale, () => {
      for (const key of consentKeys) {
        it(`tokenizes controller name and omits vendor identity in ${key}`, () => {
          const label = messages[key]
          expect(typeof label).toBe('string')
          expect(label).toContain('{controllerName}')
          expect(label).toContain('{termsLink}')
          expect(label).toContain('{privacyLink}')
          for (const marker of forbiddenVendorMarkers) {
            expect(label).not.toContain(marker)
          }
        })
      }

      it('provides a neutral controllerFallback without vendor identity', () => {
        const fallback = messages['onboarding.form.controllerFallback']
        expect(typeof fallback).toBe('string')
        expect(fallback.trim().length).toBeGreaterThan(0)
        for (const marker of forbiddenVendorMarkers) {
          expect(fallback).not.toContain(marker)
        }
      })

      it('uses a neutral tokenized legalEntity disclosure template without vendor details', () => {
        const disclosure = messages['onboarding.form.legalEntity']
        expect(typeof disclosure).toBe('string')
        expect(disclosure).toContain('{details}')
        for (const marker of forbiddenVendorMarkers) {
          expect(disclosure).not.toContain(marker)
        }
      })
    })
  }

  it('contains no hardcoded vendor entity strings in OnboardingPageClient.tsx', () => {
    const source = readFileSync(
      resolve(__dirname, '../modules/onboarding/frontend/onboarding/OnboardingPageClient.tsx'),
      'utf8',
    )
    for (const marker of forbiddenVendorMarkers) {
      expect(source).not.toContain(marker)
    }
  })
})
