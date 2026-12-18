/** @jest-environment jsdom */

import * as React from 'react'
import { act } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { hydrateRoot, type Root } from 'react-dom/client'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { resolveDateLocaleSettings } from '@open-mercato/shared/lib/date-locale/resolve'
import { DateLocaleSettingsProvider } from '@open-mercato/ui/primitives/date-locale-settings'

jest.mock('next/dynamic', () => ({ __esModule: true, default: () => () => null }))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({ useCurrentOrganization: () => null }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn(async () => ({ ok: false })) }))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({ useGuardedMutation: () => ({ runMutation: jest.fn() }) }))
jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => {
  const widgets: never[] = []
  return { useInjectionWidgets: () => ({ widgets }) }
})
jest.mock('../useCalendarItems', () => {
  const result = { items: [], isLoading: true, error: null, truncated: false, externalSourceFailures: [], typeLabels: {}, typeColors: {}, typeIcons: {}, refetch: jest.fn() }
  return { useCalendarItems: () => result }
})
jest.mock('../useCalendarPreferences', () => ({
  useCalendarPreferences: () => ({ preferences: {}, hydrated: false, userId: null, setPreferences: jest.fn() }),
}))
jest.mock('../useStaffAvailability', () => ({ useStaffAvailability: () => ({}) }))
jest.mock('../CalendarHeader', () => ({ CalendarHeader: () => null }))
jest.mock('../CalendarToolbar', () => ({ CalendarToolbar: () => null }))
jest.mock('../CalendarTabs', () => ({ CalendarTabs: () => null }))
jest.mock('../UpcomingCards', () => ({ UpcomingCards: () => null }))
jest.mock('../TimeGrid', () => ({ TimeGrid: () => null }))
jest.mock('../MonthGrid', () => ({ MonthGrid: () => null }))
jest.mock('../AgendaList', () => ({ AgendaList: () => null }))
jest.mock('../ShortcutsDialog', () => ({ ShortcutsDialog: () => null }))
jest.mock('../CalendarSettingsModal', () => ({ CalendarSettingsModal: () => null }))

import { CalendarScreen } from '../CalendarScreen'

function calendar(timeZone: string | null) {
  const settings = { ...resolveDateLocaleSettings({}), timeZone }
  return (
    <I18nProvider locale="en" dict={{}}>
      <DateLocaleSettingsProvider value={settings}>
        <CalendarScreen />
      </DateLocaleSettingsProvider>
    </I18nProvider>
  )
}

describe('CalendarScreen timezone footer hydration', () => {
  let runtimeZone = 'UTC'
  let root: Root | undefined
  let container: HTMLDivElement

  beforeEach(() => {
    const DateTimeFormat = Intl.DateTimeFormat
    jest.spyOn(Intl, 'DateTimeFormat').mockImplementation((locales, options) => new DateTimeFormat(locales, {
      ...options,
      timeZone: options?.timeZone ?? runtimeZone,
    }))
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-18T12:00:00Z'))
    container = document.createElement('div')
    document.body.appendChild(container)
    window.sessionStorage.clear()
  })

  afterEach(async () => {
    await act(async () => root?.unmount())
    root = undefined
    container.remove()
    jest.restoreAllMocks()
  })

  it.each([
    { configured: null, expected: 'Europe/Warsaw (GMT+1)' },
    { configured: 'Europe/Warsaw', expected: 'Europe/Warsaw (GMT+1)' },
    { configured: 'Asia/Kolkata', expected: 'Asia/Kolkata (GMT+5:30)' },
  ])('hydrates UTC server HTML in a Warsaw browser with timezone $configured', async ({ configured, expected }) => {
    runtimeZone = 'UTC'
    const serverHtml = renderToString(calendar(configured))
    runtimeZone = 'Europe/Warsaw'
    const initialClientHtml = renderToString(calendar(configured))
    container.innerHTML = serverHtml
    const onRecoverableError = jest.fn()
    await act(async () => {
      root = hydrateRoot(container, calendar(configured), { onRecoverableError })
    })
    expect(onRecoverableError).not.toHaveBeenCalled()
    expect(initialClientHtml).toBe(serverHtml)
    expect(container.querySelector('footer')?.textContent).toContain(expected)
    await act(async () => { root?.render(calendar('America/New_York')) })
    expect(container.querySelector('footer')?.textContent).toContain('America/New_York (GMT-5)')
  })
})
