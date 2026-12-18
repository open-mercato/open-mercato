/**
 * @jest-environment jsdom
 */

import '@testing-library/jest-dom'
import userEvent from '@testing-library/user-event'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { GlobalNoticeBars } from '../GlobalNoticeBars'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string) => fallback ?? key,
}))

jest.mock('next/link', () => {
  const React = jest.requireActual<typeof import('react')>('react')
  return {
    __esModule: true,
    default: React.forwardRef<HTMLAnchorElement, React.ComponentProps<'a'>>(
      function MockLink({ children, onClick, ...props }, ref) {
        return (
          <a {...props} ref={ref} onClick={(event) => {
            onClick?.(event)
            if (!event.defaultPrevented && props.href) {
              event.preventDefault()
              window.history.pushState({}, '', props.href)
            }
          }}>{children}</a>
        )
      },
    ),
  }
})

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
  const originalResizeObserver = global.ResizeObserver

  beforeAll(() => {
    global.ResizeObserver = jest.fn().mockImplementation(() => ({
      observe: jest.fn(),
      unobserve: jest.fn(),
      disconnect: jest.fn(),
    }))
  })

  afterAll(() => {
    global.ResizeObserver = originalResizeObserver
  })

  beforeEach(() => {
    clearCookies()
    window.history.replaceState({}, '', '/')
  })

  it('shows the short notice with settings, dismiss and accept actions', () => {
    render(<GlobalNoticeBars />)

    expect(screen.getByText('We use cookies.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cookie settings' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Accept cookies' })).toBeInTheDocument()
  })

  it('stores the acknowledgement and hides the notice on accept', () => {
    render(<GlobalNoticeBars />)

    fireEvent.click(screen.getByRole('button', { name: 'Accept cookies' }))

    expect(readCookie('om_cookie_notice_ack')).toBe('ack')
    expect(screen.queryByText('We use cookies.')).not.toBeInTheDocument()
  })

  it('stores the dismissal and hides the notice on dismiss', () => {
    render(<GlobalNoticeBars />)

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))

    expect(readCookie('om_cookie_notice_ack')).toBe('dismissed')
    expect(screen.queryByText('We use cookies.')).not.toBeInTheDocument()
  })

  it('opens the settings panel with the essential category and the privacy link', () => {
    render(<GlobalNoticeBars />)

    fireEvent.click(screen.getByRole('button', { name: 'Cookie settings' }))

    expect(screen.getByRole('dialog', { name: 'Cookie settings' })).toBeInTheDocument()
    const essential = screen.getByRole('switch', { name: 'Essential' })
    expect(essential).toBeChecked()
    expect(essential).toBeDisabled()
    expect(essential).toHaveAccessibleDescription('Always on')
    expect(screen.getByRole('link', { name: 'common.privacy' })).toHaveAttribute('href', '/privacy')
    expect(screen.getByText('We use cookies.')).toBeInTheDocument()
  })

  it.each(['/backend/customers', '/privacy'])(
    'closes only settings when following privacy from %s',
    async (pathname) => {
      window.history.replaceState({}, '', pathname)
      document.cookie = 'om_locale=pl; path=/'
      const user = userEvent.setup()
      render(<GlobalNoticeBars />)

      await user.click(screen.getByRole('button', { name: 'Cookie settings' }))
      await user.click(screen.getByRole('link', { name: 'common.privacy' }))

      expect(window.location.pathname).toBe('/privacy')
      expect(screen.queryByRole('dialog', { name: 'Cookie settings' })).not.toBeInTheDocument()
      expect(screen.getByText('We use cookies.')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Dismiss' })).toBeVisible()
      expect(screen.getByRole('button', { name: 'Accept cookies' })).toBeVisible()
      expect(readCookie('om_cookie_notice_ack')).toBeNull()
      expect(readCookie('om_locale')).toBe('pl')

      await user.click(screen.getByRole('button', { name: 'Cookie settings' }))
      expect(screen.getByRole('dialog', { name: 'Cookie settings' })).toBeVisible()
      expect(screen.getByRole('switch', { name: 'Essential' })).toBeChecked()
    },
  )

  it('closes settings on keyboard privacy activation and restores focus', async () => {
    const user = userEvent.setup()
    render(<GlobalNoticeBars />)
    const trigger = screen.getByRole('button', { name: 'Cookie settings' })
    await user.tab()
    expect(trigger).toHaveFocus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Cookie settings' })).toHaveFocus())
    await user.tab()
    expect(screen.getByRole('link', { name: 'common.privacy' })).toHaveFocus()
    await user.keyboard('{Enter}')

    expect(window.location.pathname).toBe('/privacy')
    expect(screen.queryByRole('dialog', { name: 'Cookie settings' })).not.toBeInTheDocument()
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(readCookie('om_cookie_notice_ack')).toBeNull()
  })

  it('closes settings with Escape without acknowledging cookies', async () => {
    const user = userEvent.setup()
    render(<GlobalNoticeBars />)
    const trigger = screen.getByRole('button', { name: 'Cookie settings' })
    await user.click(trigger)
    await user.keyboard('{Escape}')

    expect(screen.queryByRole('dialog', { name: 'Cookie settings' })).not.toBeInTheDocument()
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(screen.getByText('We use cookies.')).toBeInTheDocument()
    expect(readCookie('om_cookie_notice_ack')).toBeNull()
  })

  it('stays hidden once the notice was acknowledged', () => {
    document.cookie = 'om_cookie_notice_ack=ack; path=/'

    render(<GlobalNoticeBars />)

    expect(screen.queryByText('We use cookies.')).not.toBeInTheDocument()
  })
})
