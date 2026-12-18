/** @jest-environment jsdom */

import * as React from 'react'
import { act } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { hydrateRoot, type Root } from 'react-dom/client'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'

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

function calendar() {
  return (
    <I18nProvider locale="en" dict={{}}>
      <CalendarScreen />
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
    jest.spyOn(Date.prototype, 'getTimezoneOffset').mockImplementation(() => runtimeZone === 'Europe/Warsaw' ? -60 : runtimeZone === 'Asia/Kolkata' ? -330 : 0)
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
    { browserZone: 'Europe/Warsaw', expectedOffset: 'GMT+1' },
    { browserZone: 'Asia/Kolkata', expectedOffset: 'GMT+5:30' },
  ])('hydrates UTC server HTML in a $browserZone browser', async ({ browserZone, expectedOffset }) => {
    const resolvedZone = new Intl.DateTimeFormat('en', { timeZone: browserZone }).resolvedOptions().timeZone
    const expected = `${resolvedZone} (${expectedOffset})`
    runtimeZone = 'UTC'
    const serverHtml = renderToString(calendar())
    runtimeZone = browserZone
    const initialClientHtml = renderToString(calendar())
    container.innerHTML = serverHtml
    const onRecoverableError = jest.fn()
    await act(async () => {
      root = hydrateRoot(container, calendar(), { onRecoverableError })
    })
    expect(onRecoverableError).not.toHaveBeenCalled()
    expect(initialClientHtml).toBe(serverHtml)
    expect(container.querySelector('footer')?.textContent).toContain(expected)
  })
})
