import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import OnboardingPageClient from '../modules/onboarding/frontend/onboarding/OnboardingPageClient'

jest.mock('next/image', () => ({
  __esModule: true,
  default: ({ priority: _priority, ...props }: React.ImgHTMLAttributes<HTMLImageElement> & { priority?: boolean }) => (
    <img {...props} alt={props.alt ?? ''} />
  ),
}))

jest.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useLocale: () => 'en',
  useT: () => (key: string) => key,
}))

describe('onboarding legal entity resolution and rendering', () => {
  it('interpolates configured controller name and renders disclosure; hides disclosure when unconfigured', () => {
    const unconfiguredHtml = renderToStaticMarkup(
      <OnboardingPageClient onboardingEnabled={true} legalEntity={null} />,
    )
    expect(unconfiguredHtml).toContain('the operator of this service')
    expect(unconfiguredHtml).not.toContain('Data controller:')

    const configuredHtml = renderToStaticMarkup(
      <OnboardingPageClient
        onboardingEnabled={true}
        legalEntity={{
          name: 'Contoso Corp',
          address: '42 Harbor Way',
          registration: 'Reg 99999',
        }}
      />,
    )
<<<<<<< HEAD
    expect(configuredHtml).toContain('direct marketing from Contoso Corp')
    expect(configuredHtml).toContain('Data controller: Contoso Corp, 42 Harbor Way, Reg 99999')
=======
    const configured = parser.parseFromString(configuredHtml, 'text/html')
    expect(configured.getElementById('marketingConsent')?.closest('label')?.textContent)
      .toContain('direct marketing from Contoso Corp')
    expect(configured.body.textContent).toContain('Data controller: Contoso Corp, 42 Harbor Way, Reg 99999')
    expect(configured.querySelector('input[name="password"]')).toBeNull()
    expect(configured.querySelector('input[name="confirmPassword"]')).toBeNull()
>>>>>>> a7b03e28e8 (fix(onboarding): set password and confirm details on email verification (#13918) (#14251))
  })
})
