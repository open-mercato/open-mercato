import { createFallbackTranslator } from '@open-mercato/shared/lib/i18n/translate'
import { renderOnboardingMarketingLabel } from '../marketing-label'

test('renders the localized controller and link text in template order', () => {
  const translate = createFallbackTranslator({
    'onboarding.form.marketingLabel': '{privacyLink} — Zgoda dla {{controllerName}} — {termsLink}',
    'onboarding.form.privacyLink': 'Polityka prywatności',
    'onboarding.form.termsLink': 'Regulamin',
  })
  const label = renderOnboardingMarketingLabel(translate, { name: ' Firma {termsLink} ' })

  expect(label.text).toBe('Polityka prywatności — Zgoda dla Firma {termsLink} — Regulamin')
  expect(label.parts.filter((part) => part.href).map((part) => part.href)).toEqual(['/privacy', '/terms'])
})

test('renders the localized fallback when no controller is configured', () => {
  const translate = createFallbackTranslator({
    'onboarding.form.marketingLabel': 'Zgoda dla {controllerName}',
    'onboarding.form.controllerFallback': 'operatora usługi',
  })

  expect(renderOnboardingMarketingLabel(translate, null).text).toBe('Zgoda dla operatora usługi')
})
