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

function clearNoticeCookies() {
  document.cookie = 'om_demo_notice_ack=; path=/; max-age=0; SameSite=Lax'
  document.cookie = 'om_cookie_notice_ack=; path=/; max-age=0; SameSite=Lax'
}

describe('GlobalNoticeBars', () => {
  beforeEach(() => {
    clearNoticeCookies()
    document.body.style.paddingBottom = ''
    document.documentElement.style.scrollPaddingBottom = ''
  })

  afterEach(() => {
    clearNoticeCookies()
    document.body.style.paddingBottom = ''
    document.documentElement.style.scrollPaddingBottom = ''
  })

  it('renders both notices collapsed by default in demo mode and expands demo details on demand', () => {
    render(<GlobalNoticeBars demoModeEnabled={true} />)

    expect(screen.getByText('Demo Environment')).toBeInTheDocument()
    expect(screen.getByText(/We use essential cookies/i)).toBeInTheDocument()
    expect(screen.queryByText(/This instance is provided for demo purposes only/i)).not.toBeInTheDocument()

    const expandButton = screen.getByRole('button', { name: /Expand/i })
    expect(expandButton).toHaveAttribute('aria-expanded', 'false')

    fireEvent.click(expandButton)
    expect(screen.getByRole('button', { name: /Collapse/i })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText(/This instance is provided for demo purposes only/i)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Install Open Mercato locally/i })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Collapse/i }))
    expect(screen.queryByText(/This instance is provided for demo purposes only/i)).not.toBeInTheDocument()
  })

  it('dismisses demo and cookie notices independently with existing cookie names and values', () => {
    render(<GlobalNoticeBars demoModeEnabled={true} />)

    fireEvent.click(screen.getByRole('button', { name: /Dismiss demo notice/i }))
    expect(document.cookie).toContain('om_demo_notice_ack=ack')
    expect(screen.queryByText('Demo Environment')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Accept cookies/i })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Accept cookies/i }))
    expect(document.cookie).toContain('om_cookie_notice_ack=ack')
    expect(screen.queryByRole('button', { name: /Accept cookies/i })).not.toBeInTheDocument()
  })

  it('records dismissed cookie notice value when Dismiss is clicked', () => {
    render(<GlobalNoticeBars demoModeEnabled={false} />)

    expect(screen.queryByText('Demo Environment')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Dismiss$/i }))
    expect(document.cookie).toContain('om_cookie_notice_ack=dismissed')
    expect(screen.queryByRole('button', { name: /^Dismiss$/i })).not.toBeInTheDocument()
  })

  it('reserves bottom padding while notices are visible and restores it when all notices are dismissed', () => {
    render(<GlobalNoticeBars demoModeEnabled={true} />)

    expect(document.body.style.paddingBottom).toMatch(/^\d+px$/)
    expect(document.documentElement.style.scrollPaddingBottom).toMatch(/^\d+px$/)

    fireEvent.click(screen.getByRole('button', { name: /Dismiss demo notice/i }))
    expect(document.body.style.paddingBottom).toMatch(/^\d+px$/)

    fireEvent.click(screen.getByRole('button', { name: /Accept cookies/i }))
    expect(document.body.style.paddingBottom).toBe('')
    expect(document.documentElement.style.scrollPaddingBottom).toBe('')
  })
})
