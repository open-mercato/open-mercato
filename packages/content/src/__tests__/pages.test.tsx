/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { resolveSampleDocument } from '../modules/content/lib/sampleDocuments'
import type { ResolvedPublicLegalPage } from '../modules/content/lib/publicPageResolver'

const mockResolvePublicLegalPage = jest.fn<
  Promise<ResolvedPublicLegalPage>,
  Parameters<typeof import('../modules/content/lib/publicPageResolver').resolvePublicLegalPage>
>()
const mockGetAuthFromCookies = jest.fn()
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromCookies: (...args: unknown[]) => mockGetAuthFromCookies(...args),
}))

const mockHeaders = { get: jest.fn() }
const mockContainer = { resolve: jest.fn() }
const mockCreateRequestContainer = jest.fn(async () => mockContainer)
const mockReadHeaders = jest.fn(async () => mockHeaders)
const mockResolveTranslations = jest.fn(async () => ({
  locale: 'pl',
  translate: (key: string, fallback?: string, params: Record<string, string> = {}) =>
    (fallback ?? key).replace(/\{(\w+)\}/g, (token, name: string) => params[name] ?? token),
}))

jest.mock('next/headers', () => ({
  headers: () => mockReadHeaders(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: () => mockCreateRequestContainer(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: () => mockResolveTranslations(),
}))

jest.mock('next/link', () => {
  const React = require('react')
  return React.forwardRef(({ children, href, ...rest }: any, ref: React.ForwardedRef<HTMLAnchorElement>) => (
    <a href={typeof href === 'string' ? href : href?.toString?.()} ref={ref} {...rest}>
      {children}
    </a>
  ))
})

jest.mock('../modules/content/lib/publicPageResolver', () => ({
  resolvePublicLegalPage: (...args: Parameters<typeof mockResolvePublicLegalPage>) => mockResolvePublicLegalPage(...args),
}))

import PrivacyPage from '../modules/content/frontend/privacy/page'
import TermsPage from '../modules/content/frontend/terms/page'

describe('PrivacyPage and TermsPage server rendering', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetAuthFromCookies.mockResolvedValue(null)
  })

  it('renders PrivacyPage fallback sample with warning banner when unconfigured', async () => {
    const sample = resolveSampleDocument('privacy', null)
    mockResolvePublicLegalPage.mockResolvedValue({
      kind: 'privacy',
      title: sample.title,
      markdown: sample.markdown,
      isSample: true,
      version: 0,
      effectiveAt: null,
      contentHash: sample.contentHash,
      siteName: null,
      locale: 'en',
      hostClass: 'unknown',
    })

    render(await PrivacyPage())

    expect(mockReadHeaders).toHaveBeenCalledTimes(1)
    expect(mockResolveTranslations).toHaveBeenCalledTimes(1)
    expect(mockCreateRequestContainer).toHaveBeenCalledTimes(1)
    expect(mockResolvePublicLegalPage).toHaveBeenCalledWith('privacy', {
      headers: mockHeaders,
      container: mockContainer,
      locale: 'pl',
    })
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Privacy Policy')
    expect(screen.getByTestId('legal-sample-banner')).toBeTruthy()
    expect(screen.getByText('Sample document — replace before production')).toBeTruthy()
    const article = document.querySelector('article')
    expect(article).toBeTruthy()
    const termsLinks = within(article!).getAllByRole('link').filter((link) => link.getAttribute('href') === '/terms')
    expect(termsLinks.length).toBeGreaterThan(0)
  })

  it('passes a neutral request scope when Next headers are unavailable', async () => {
    mockReadHeaders.mockImplementationOnce(() => {
      throw new Error('[internal] No request store')
    })
    const sample = resolveSampleDocument('privacy', null)
    mockResolvePublicLegalPage.mockResolvedValue({
      ...sample,
      kind: 'privacy',
      isSample: true,
      version: 0,
      effectiveAt: null,
      siteName: null,
      hostClass: 'unknown',
    })

    render(await PrivacyPage())

    expect(mockCreateRequestContainer).not.toHaveBeenCalled()
    expect(mockResolvePublicLegalPage).toHaveBeenCalledWith('privacy', {
      headers: null,
      container: null,
      locale: 'pl',
    })
    expect(screen.getByTestId('legal-sample-banner')).toBeTruthy()
  })

  it('renders TermsPage fallback sample with warning banner when unconfigured', async () => {
    const sample = resolveSampleDocument('terms', null)
    mockResolvePublicLegalPage.mockResolvedValue({
      kind: 'terms',
      title: sample.title,
      markdown: sample.markdown,
      isSample: true,
      version: 0,
      effectiveAt: null,
      contentHash: sample.contentHash,
      siteName: null,
      locale: 'en',
      hostClass: 'platform',
    })

    render(await TermsPage())

    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Terms of Service')
    expect(screen.getByTestId('legal-sample-banner')).toBeTruthy()
    const article = document.querySelector('article')
    const privacyLinks = within(article!).getAllByRole('link').filter((link) => link.getAttribute('href') === '/privacy')
    expect(privacyLinks.length).toBeGreaterThan(0)
  })

  it('renders published legal document without sample banner and uses configured site name', async () => {
    mockResolvePublicLegalPage.mockResolvedValue({
      kind: 'privacy',
      title: 'Acme Privacy Notice',
      markdown: '## 1. Custom Clause\n\nOperated by **Acme Corp**.\n\n- Encrypted storage',
      isSample: false,
      version: 3,
      effectiveAt: '2026-06-01T00:00:00.000Z',
      contentHash: 'sha256:1234',
      siteName: 'Acme Corp',
      locale: 'en',
      hostClass: 'tenant',
    })

    render(await PrivacyPage())

    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Acme Privacy Notice')
    expect(screen.queryByTestId('legal-sample-banner')).toBeNull()
    expect(screen.getByText('1. Custom Clause')).toBeTruthy()
    expect(screen.getByText('Encrypted storage')).toBeTruthy()
    expect(screen.getByText(/Version 3/)).toBeTruthy()
    expect(document.querySelector('footer')?.textContent).toContain('Acme Corp')
  })

  it('strips unsafe javascript: links from rendered markdown', async () => {
    mockResolvePublicLegalPage.mockResolvedValue({
      kind: 'terms',
      title: 'Safe Terms',
      markdown: 'Click [bad](javascript:alert(1)) or [safe](https://example.com).',
      isSample: false,
      version: 1,
      effectiveAt: '2026-06-01T00:00:00.000Z',
      contentHash: 'sha256:5678',
      siteName: 'Safe Co',
      locale: 'en',
      hostClass: 'tenant',
    })

    render(await TermsPage())

    const article = document.querySelector('article')!
    const links = within(article).getAllByRole('link')
    expect(links).toHaveLength(1)
    expect(links[0]).toHaveAttribute('href', 'https://example.com')
    expect(article.textContent).toContain('bad')
  })
  it.each([['privacy', PrivacyPage], ['terms', TermsPage]] as const)(
    'renders %s account actions per request without changing the public document scope', async (kind, Page) => {
      const sample = resolveSampleDocument(kind, null)
      mockResolvePublicLegalPage.mockResolvedValue({
        ...sample, kind, isSample: true, version: 0, effectiveAt: null, siteName: null, hostClass: 'unknown',
      })
      mockGetAuthFromCookies.mockResolvedValueOnce({ sub: 'staff-a', tenantId: 'private-tenant', orgId: 'private-org' })
      render(await Page())
      expect(screen.queryAllByRole('link', { name: 'Login' })).toHaveLength(0)
      expect(screen.getByTestId('legal-sample-banner')).toBeTruthy()
      const authenticatedArticle = document.querySelector('article')?.innerHTML
      fireEvent.keyDown(screen.getByRole('button', { name: 'Account' }), { key: 'Enter' })
      expect(await screen.findByRole('menuitem', { name: 'Profile' })).toHaveAttribute('href', '/backend/profile')
      expect(screen.getByRole('menuitem', { name: 'Settings' })).toHaveAttribute('href', '/backend/settings')
      const logout = screen.getByRole('menuitem', { name: 'Logout' })
      expect(logout).toHaveAttribute('type', 'submit')
      expect(logout.closest('form')).toHaveAttribute('method', 'POST')
      expect(logout.closest('form')).toHaveAttribute('action', '/api/auth/logout')
      const submit = jest.fn((event: Event) => event.preventDefault())
      logout.closest('form')?.addEventListener('submit', submit)
      fireEvent.click(logout)
      expect(submit).toHaveBeenCalledTimes(1)
      expect(logout.closest('form')).toBeInTheDocument()
      cleanup()
      render(await Page())
      expect(screen.getAllByRole('link', { name: 'Login' })).toHaveLength(2)
      expect(screen.queryByRole('button', { name: 'Account' })).toBeNull()
      expect(document.querySelector('article')?.innerHTML).toBe(authenticatedArticle)
      expect(mockGetAuthFromCookies).toHaveBeenNthCalledWith(1, mockContainer)
      expect(mockGetAuthFromCookies).toHaveBeenNthCalledWith(2, mockContainer)
      for (const call of mockResolvePublicLegalPage.mock.calls) {
        expect(call).toEqual([kind, { headers: mockHeaders, container: mockContainer, locale: 'pl' }])
      }
    },
  )

})
