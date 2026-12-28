import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'

export function renderOnboardingMarketingLabel(
  translate: TranslateWithFallbackFn,
  legalEntity: { name: string } | null,
) {
  const controllerName = legalEntity?.name?.trim()
    || translate('onboarding.form.controllerFallback', 'the operator of this service')
  const template = translate(
    'onboarding.form.marketingLabel',
    "I consent to receiving direct marketing from {controllerName} by email at the address I provide. I'm aware that I can withdraw my consent at any time (e.g., via the unsubscribe link), and that {controllerName} may also process my email address under its legitimate interests to manage its mailing list, keep proof of my consent, and record opt-outs. See our {termsLink} and {privacyLink}.",
  )
  const parts = template.split(/(\{\{(?:controllerName|termsLink|privacyLink)\}\}|\{(?:controllerName|termsLink|privacyLink)\})/).map((part) => {
    switch (part.replace(/^\{\{|\}\}$/g, (braces) => braces[0])) {
      case '{controllerName}':
        return { text: controllerName }
      case '{termsLink}':
        return { text: translate('onboarding.form.termsLink', 'Terms of Service'), href: '/terms' }
      case '{privacyLink}':
        return { text: translate('onboarding.form.privacyLink', 'Privacy Policy'), href: '/privacy' }
      default:
        return { text: part }
    }
  })
  return { parts, text: parts.map((part) => part.text).join('') }
}
