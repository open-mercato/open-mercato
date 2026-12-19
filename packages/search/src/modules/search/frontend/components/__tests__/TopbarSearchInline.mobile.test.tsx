/** @jest-environment jsdom */

import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn() }),
}))

jest.mock('next/link', () => {
  const MockLink = ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => (
    <a href={href} {...rest}>{children}</a>
  )
  MockLink.displayName = 'MockLink'
  return MockLink
})

jest.mock('@open-mercato/ui/primitives/icon-button', () => ({
  IconButton: ({ size, variant, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { size?: string; variant?: string }) => <button {...props} />,
}), { virtual: true })
jest.mock('@open-mercato/ui/backend/utils/api', () => ({
  ForbiddenError: class ForbiddenError extends Error {},
}), { virtual: true })
jest.mock('@open-mercato/shared/lib/frontend/organizationEvents', () => ({
  getCurrentOrganizationScope: () => ({ organizationId: null }),
  subscribeOrganizationScopeChanged: () => () => undefined,
}))
jest.mock('../../utils', () => ({
  fetchGlobalSearchResults: jest.fn().mockResolvedValue({ results: [], error: null }),
  hasOnlyPartialMatches: () => false,
}))

import { TopbarSearchInline } from '../TopbarSearchInline'

describe('TopbarSearchInline mobile layout (#10440)', () => {
  it('docks expanded mobile search below the topbar instead of overlaying header controls', () => {
    render(
      <I18nProvider locale="en" dict={{}}>
        <TopbarSearchInline embeddingConfigured missingConfigMessage="" />
      </I18nProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Open global search' }))
    const expanded = document.querySelector<HTMLElement>('[data-search-expanded="true"]')
    expect(expanded).not.toBeNull()
    expect(expanded?.className).toContain('max-sm:top-full')
    expect(expanded?.className).toContain('max-sm:inset-x-0')
    expect(expanded?.className).not.toContain('max-sm:top-1/2')
    expect(expanded?.className).not.toContain('max-sm:-translate-y-1/2')

    const closeToggle = screen.getByRole('button', { name: 'Cancel (Esc)' })
    fireEvent.click(closeToggle)
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.getByRole('button', { name: 'Open global search' })).toBeTruthy()
  })
})
