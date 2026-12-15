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
    expect(configuredHtml).toContain('direct marketing from Contoso Corp')
    expect(configuredHtml).toContain('Data controller: Contoso Corp, 42 Harbor Way, Reg 99999')
  })
})
