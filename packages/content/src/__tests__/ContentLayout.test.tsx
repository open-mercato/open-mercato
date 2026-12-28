/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { render, screen, within } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { ContentLayout } from '../modules/content/frontend/components/ContentLayout'

jest.mock('next/link', () => {
  const React = require('react')
  return React.forwardRef(({ children, href, ...rest }: any, ref: React.ForwardedRef<HTMLAnchorElement>) => (
    <a href={typeof href === 'string' ? href : href?.toString?.()} ref={ref} {...rest}>
      {children}
    </a>
  ))
})

describe('ContentLayout', () => {
  it('renders the title as an h1 heading and neutral default brand name', () => {
    render(
      <ContentLayout title="Test Title">
        <p>Body content</p>
      </ContentLayout>,
    )
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Test Title')
    const logoLink = screen.getByLabelText('Go to the Service home page')
    expect(logoLink).toHaveAttribute('href', '/')
    expect(document.querySelector('footer')?.textContent).toContain('Service')
    expect(document.body.textContent).not.toContain('Open Mercato')
  })

  it('translates omitted account menu and footer labels for signed-in visitors', () => {
    render(
      <I18nProvider locale="pl" dict={{ 'content.legal.account': 'Konto', 'content.legal.profile': 'Profil' }}>
        <ContentLayout title="Strona" isAuthenticated>
          <p>Treść</p>
        </ContentLayout>
      </I18nProvider>,
    )
    expect(screen.getByRole('button', { name: 'Konto' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Profil' })).toHaveAttribute('href', '/backend/profile')
  })

  it('uses the configured siteName in header and footer', () => {
    render(
      <ContentLayout title="Privacy" siteName="Acme Holdings">
        <p>Body</p>
      </ContentLayout>,
    )
    expect(screen.getByLabelText('Go to the Acme Holdings home page')).toHaveAttribute('href', '/')
    const footer = document.querySelector('footer')!
    expect(footer.textContent).toContain('Acme Holdings')
    expect(footer.textContent).toContain(String(new Date().getFullYear()))
  })

  it('renders banner, intro, breadcrumb, and article landmarks', () => {
    render(
      <ContentLayout
        title="Page"
        intro="Effective 2026"
        banner={<div data-testid="custom-banner">Banner</div>}
        breadcrumb={[
          { label: 'Home', href: '/' },
          { label: 'Current Page' },
        ]}
      >
        <p>Paragraph one</p>
      </ContentLayout>,
    )
    expect(screen.getByTestId('custom-banner')).toBeTruthy()
    expect(screen.getByText('Effective 2026')).toBeTruthy()
    const breadcrumbNav = screen.getByRole('navigation', { name: 'Breadcrumb' })
    expect(within(breadcrumbNav).getByText('Home').closest('a')).toHaveAttribute('href', '/')
    expect(within(breadcrumbNav).getByText('Current Page').tagName).toBe('SPAN')
    expect(document.querySelector('header')).toBeTruthy()
    expect(document.querySelector('main')).toBeTruthy()
    expect(document.querySelector('footer')).toBeTruthy()
    expect(document.querySelector('article')?.className).toContain('prose')
  })

  it('renders footer links for Home, Login, Terms, and Privacy', () => {
    render(
      <ContentLayout title="Page">
        <p>Body</p>
      </ContentLayout>,
    )
    const footer = document.querySelector('footer')!
    const hrefs = within(footer).getAllByRole('link').map((l) => l.getAttribute('href'))
    expect(hrefs).toContain('/')
    expect(hrefs).toContain('/login')
    expect(hrefs).toContain('/terms')
    expect(hrefs).toContain('/privacy')
  })
})
