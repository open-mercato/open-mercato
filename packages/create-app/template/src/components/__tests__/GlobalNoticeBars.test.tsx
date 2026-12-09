/**
 * @jest-environment jsdom
 */

import '@testing-library/jest-dom'
import { fireEvent, render, screen } from '@testing-library/react'
import { GlobalNoticeBars } from '../GlobalNoticeBars'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string) => fallback ?? key,
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, className }: { href: string; children: React.ReactNode; className?: string }) => (
    <a href={href} className={className}>{children}</a>
  ),
}))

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

describe('GlobalNoticeBars cookie notice', () => {
  beforeEach(() => {
    clearCookies()
  })

  it('shows the short notice with settings, dismiss and accept actions', () => {
    render(<GlobalNoticeBars demoModeEnabled={false} />)

    expect(screen.getByText('We use cookies.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cookie settings' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Accept cookies' })).toBeInTheDocument()
  })

  it('stores the acknowledgement and hides the notice on accept', () => {
    render(<GlobalNoticeBars demoModeEnabled={false} />)

    fireEvent.click(screen.getByRole('button', { name: 'Accept cookies' }))

    expect(readCookie('om_cookie_notice_ack')).toBe('ack')
    expect(screen.queryByText('We use cookies.')).not.toBeInTheDocument()
  })

  it('stores the dismissal and hides the notice on dismiss', () => {
    render(<GlobalNoticeBars demoModeEnabled={false} />)

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))

    expect(readCookie('om_cookie_notice_ack')).toBe('dismissed')
    expect(screen.queryByText('We use cookies.')).not.toBeInTheDocument()
  })

  it('opens the settings panel with the essential category and the privacy link', () => {
    render(<GlobalNoticeBars demoModeEnabled={false} />)

    fireEvent.click(screen.getByRole('button', { name: 'Cookie settings' }))

    expect(screen.getByRole('dialog', { name: 'Cookie settings' })).toBeInTheDocument()
    const essential = screen.getByRole('switch', { name: 'Essential' })
    expect(essential).toBeChecked()
    expect(essential).toBeDisabled()
    expect(essential).toHaveAccessibleDescription('Always on')
    expect(screen.getByRole('link', { name: 'common.privacy' })).toHaveAttribute('href', '/privacy')
    expect(screen.getByText('We use cookies.')).toBeInTheDocument()
  })

  it('stays hidden once the notice was acknowledged', () => {
    document.cookie = 'om_cookie_notice_ack=ack; path=/'

    render(<GlobalNoticeBars demoModeEnabled={false} />)

    expect(screen.queryByText('We use cookies.')).not.toBeInTheDocument()
  })
})
