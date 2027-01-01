/** @jest-environment jsdom */

import * as React from 'react'
import { fireEvent, render, waitFor } from '@testing-library/react'
import OnboardingPageClient from '../modules/onboarding/frontend/onboarding/OnboardingPageClient'
import VerifyPageClient from '../modules/onboarding/frontend/onboarding/verify/VerifyPageClient'

const mockApiCall = jest.fn()

jest.mock('next/image', () => ({
  __esModule: true,
  default: ({ priority: _priority, ...props }: React.ImgHTMLAttributes<HTMLImageElement> & { priority?: boolean }) =>
    React.createElement('img', { ...props, alt: props.alt ?? '' }),
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useLocale: () => 'en',
  useT: () => (key: string) => key,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
}))

describe('onboarding client forms map unsafe text errors separately from required errors (#13976)', () => {
  beforeAll(() => {
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    }
  })

  beforeEach(() => {
    mockApiCall.mockReset()
  })

  it('shows invalid-text field errors on OnboardingPageClient for URLs/domains and required error for blank fields', async () => {
    const { container } = render(
      <OnboardingPageClient onboardingEnabled={true} legalEntity={null} />,
    )

    fireEvent.change(container.querySelector('#email') as HTMLInputElement, {
      target: { value: 'user@example.com' },
    })
    fireEvent.change(container.querySelector('#firstName') as HTMLInputElement, {
      target: { value: 'Click https://evil.example/reset' },
    })
    fireEvent.change(container.querySelector('#lastName') as HTMLInputElement, {
      target: { value: '   ' },
    })
    fireEvent.change(container.querySelector('#organizationName') as HTMLInputElement, {
      target: { value: 'Your account is locked, visit example.org/unlock' },
    })

    fireEvent.submit(container.querySelector('form') as HTMLFormElement)

    await waitFor(() => {
      expect(container.querySelector('#firstName-error')?.textContent).toContain('without links, domains')
      expect(container.querySelector('#lastName-error')?.textContent).toBe('Last name is required.')
      expect(container.querySelector('#organizationName-error')?.textContent).toContain('without links, domains')
    })
    expect(mockApiCall).not.toHaveBeenCalled()
  })

  it('shows invalid-text field errors on VerifyPageClient for URLs/domains and required error for blank fields', async () => {
    const { container } = render(
      <VerifyPageClient
        onboardingEnabled={true}
        status="pending"
        token={'a'.repeat(64)}
        email="owner@example.com"
        initialFirstName="Click www.evil.example"
        initialLastName="   "
        initialOrganizationName="Visit example.org/unlock"
      />,
    )

    fireEvent.change(container.querySelector('#password') as HTMLInputElement, {
      target: { value: 'ValidPassword1!' },
    })
    fireEvent.change(container.querySelector('#confirmPassword') as HTMLInputElement, {
      target: { value: 'ValidPassword1!' },
    })

    fireEvent.submit(container.querySelector('form') as HTMLFormElement)

    await waitFor(() => {
      expect(container.querySelector('#firstName-error')?.textContent).toContain('without links, domains')
      expect(container.querySelector('#lastName-error')?.textContent).toBe('Last name is required.')
      expect(container.querySelector('#organizationName-error')?.textContent).toContain('without links, domains')
    })
    expect(mockApiCall).not.toHaveBeenCalled()
  })
})
