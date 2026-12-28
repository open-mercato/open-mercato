/**
 * @jest-environment jsdom
 */

import '@testing-library/jest-dom'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import {
  ENTERPRISE_GDPR_NOTICE_ACK_COOKIE,
  ENTERPRISE_PRICING_URL,
} from '@open-mercato/shared/lib/enterprise/gdpr-warning'
import { EnterpriseGdprNotice } from '../EnterpriseGdprNotice'

function clearCookies() {
  for (const entry of document.cookie.split(';')) {
    const name = entry.split('=')[0]?.trim()
    if (name) document.cookie = `${name}=; path=/; max-age=0`
  }
}

function readCookie(name: string): string | null {
  for (const entry of document.cookie.split(';')) {
    const [entryName, ...rest] = entry.trim().split('=')
    if (entryName === name) return rest.join('=')
  }
  return null
}

describe('EnterpriseGdprNotice', () => {
  beforeEach(() => {
    clearCookies()
    document.body.removeAttribute('data-om-cookie-notice')
  })

  it('shows the accessible warning notice with exact pricing link and explicit acknowledge button', () => {
    render(<EnterpriseGdprNotice />)

    const region = screen.getByRole('region', { name: 'Enterprise GDPR notice' })
    expect(region).toBeInTheDocument()
    expect(screen.getByText('GDPR compliance features require Open Mercato Enterprise')).toBeInTheDocument()
    expect(
      screen.getByText(/does not by itself guarantee legal compliance/i),
    ).toBeInTheDocument()

    const link = screen.getByRole('link', { name: 'View Enterprise pricing' })
    expect(link).toHaveAttribute('href', ENTERPRISE_PRICING_URL)
    expect(link).toHaveAttribute('href', 'https://www.openmercato.com/pricing')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')

    expect(screen.getByRole('button', { name: 'Acknowledge' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument()
  })

  it('stores persistent first-party acknowledgement cookie and hides notice on acknowledge', () => {
    const { unmount } = render(<EnterpriseGdprNotice />)

    fireEvent.click(screen.getByRole('button', { name: 'Acknowledge' }))

    expect(readCookie(ENTERPRISE_GDPR_NOTICE_ACK_COOKIE)).toBe('ack')
    expect(screen.queryByRole('region', { name: 'Enterprise GDPR notice' })).not.toBeInTheDocument()

    unmount()
    render(<EnterpriseGdprNotice />)
    expect(screen.queryByRole('region', { name: 'Enterprise GDPR notice' })).not.toBeInTheDocument()
  })

  it('stores acknowledgement cookie and hides notice on dismiss button click', () => {
    render(<EnterpriseGdprNotice />)

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))

    expect(readCookie(ENTERPRISE_GDPR_NOTICE_ACK_COOKIE)).toBe('ack')
    expect(screen.queryByRole('region', { name: 'Enterprise GDPR notice' })).not.toBeInTheDocument()
  })

  it('stays hidden when already acknowledged via server prop or existing cookie', () => {
    const { unmount } = render(<EnterpriseGdprNotice initialAcknowledged={true} />)
    expect(screen.queryByRole('region', { name: 'Enterprise GDPR notice' })).not.toBeInTheDocument()
    unmount()

    document.cookie = `${ENTERPRISE_GDPR_NOTICE_ACK_COOKIE}=ack; path=/`
    render(<EnterpriseGdprNotice />)
    expect(screen.queryByRole('region', { name: 'Enterprise GDPR notice' })).not.toBeInTheDocument()
  })

  it('renders localized copy from I18nProvider', () => {
    render(
      <I18nProvider
        locale="pl"
        dict={{
          'notices.enterpriseGdpr.regionLabel': 'Informacja o Enterprise i RODO',
          'notices.enterpriseGdpr.title': 'Funkcje zgodności z RODO wymagają Open Mercato Enterprise',
          'notices.enterpriseGdpr.description': 'Włączenie Enterprise samo w sobie nie gwarantuje zgodności z prawem.',
          'notices.enterpriseGdpr.cta': 'Zobacz cennik Enterprise',
          'notices.enterpriseGdpr.acknowledge': 'Rozumiem',
          'notices.enterpriseGdpr.dismiss': 'Zamknij',
        }}
      >
        <EnterpriseGdprNotice />
      </I18nProvider>,
    )

    expect(screen.getByRole('region', { name: 'Informacja o Enterprise i RODO' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Zobacz cennik Enterprise' })).toHaveAttribute(
      'href',
      'https://www.openmercato.com/pricing',
    )
    expect(screen.getByRole('button', { name: 'Rozumiem' })).toBeInTheDocument()
  })

  it('lifts above the cookie notice bar when GlobalNoticeBars is visible', async () => {
    document.body.setAttribute('data-om-cookie-notice', 'visible')
    render(<EnterpriseGdprNotice />)

    const wrapper = screen.getByTestId('enterprise-gdpr-notice').parentElement
    expect(wrapper?.className).toContain('bottom-20')

    await act(async () => {
      document.body.removeAttribute('data-om-cookie-notice')
      await Promise.resolve()
    })

    expect(wrapper?.className).toContain('bottom-4')
  })
})
