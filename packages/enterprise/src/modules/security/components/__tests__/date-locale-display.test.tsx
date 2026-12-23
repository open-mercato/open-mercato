/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import '@testing-library/jest-dom'
import { render, screen } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import type { ResolvedDateLocaleSettings } from '@open-mercato/shared/lib/date-locale/types'
import { DateLocaleSettingsProvider } from '@open-mercato/ui/primitives/date-locale-settings'
import { SignInTime } from '../SignInDisplay'
import SecurityUserForm from '../SecurityUserForm'
import PortalMfaGraceNotice, { formatPortalMfaDeadline } from '../portal/PortalMfaGraceNotice'

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}))

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: ({ groups }: { groups?: Array<{ id: string; component?: () => React.ReactNode }> }) => (
    <div>
      {groups?.map((group) => (
        <div key={group.id}>{group.component?.()}</div>
      ))}
    </div>
  ),
}))

const CUSTOM_SETTINGS: ResolvedDateLocaleSettings = {
  locale: 'en-GB',
  dateFormat: "dd.MM.yyyy 'OM-D'",
  dateTimeFormat: "yyyy-MM-dd HH:mm 'OM-DT'",
  timeFormat: 'HH:mm',
  timeZone: 'Pacific/Kiritimati',
  firstDayOfWeek: 1,
}

function renderWithDateSettings(element: React.ReactElement, settings = CUSTOM_SETTINGS) {
  return render(
    <I18nProvider locale="en" dict={{}}>
      <DateLocaleSettingsProvider value={settings}>
        {element}
      </DateLocaleSettingsProvider>
    </I18nProvider>,
  )
}

describe('Security module date & time displays follow tenant DateLocaleSettings', () => {
  // 2026-07-12T22:30:00.000Z is 2026-07-13 12:30 in Pacific/Kiritimati (UTC+14)
  const instant = '2026-07-12T22:30:00.000Z'

  it('SignInTime formats absolute text and title tooltip in tenant zone and pattern', () => {
    renderWithDateSettings(<SignInTime value={instant} absolute />)
    const timeEl = screen.getByText('2026-07-13 12:30 OM-DT')
    expect(timeEl.tagName).toBe('TIME')
    expect(timeEl).toHaveAttribute('title', '2026-07-13 12:30 OM-DT')
  })

  it('SignInTime preserves tenant zone and pattern on its title tooltip in relative mode', () => {
    const { container } = renderWithDateSettings(<SignInTime value={instant} />)
    const timeEl = container.querySelector('time')
    expect(timeEl).not.toBeNull()
    expect(timeEl).toHaveAttribute('title', '2026-07-13 12:30 OM-DT')
  })

  it('SignInTime returns em-dash for invalid timestamps', () => {
    const { container } = renderWithDateSettings(<SignInTime value="not-a-date" absolute />)
    expect(container.textContent).toBe('—')
  })

  it('SecurityUserForm formats method lastUsed using tenant settings and falls back when missing', () => {
    renderWithDateSettings(
      <SecurityUserForm
        value={{
          userId: 'user-1',
          email: 'ada@example.com',
          enrolled: true,
          recoveryCodesRemaining: 5,
          compliant: true,
          methods: [
            { type: 'totp', label: 'Authenticator', lastUsed: instant },
            { type: 'passkey', label: 'Hardware key', lastUsed: undefined },
          ],
          resetReason: '',
        }}
        submitting={false}
        onSubmit={jest.fn()}
        onCancel={jest.fn()}
      />,
    )

    expect(screen.getByText('2026-07-13 12:30 OM-DT')).toBeInTheDocument()
    expect(screen.getByText('Unknown')).toBeInTheDocument()
  })

  it('PortalMfaGraceNotice formats the grace deadline in tenant date format and timezone', () => {
    renderWithDateSettings(<PortalMfaGraceNotice deadline={instant} />)
    expect(screen.getByTestId('portal-mfa-grace-notice')).toHaveTextContent('13.07.2026 OM-D')
    expect(formatPortalMfaDeadline('invalid-deadline', 'en', CUSTOM_SETTINGS)).toBe('invalid-deadline')
  })
})
