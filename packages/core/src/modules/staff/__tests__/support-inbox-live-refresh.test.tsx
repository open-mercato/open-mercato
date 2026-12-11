/** @jest-environment jsdom */
import * as React from 'react'
import { act, render, waitFor } from '@testing-library/react'
import { APP_EVENT_DOM_NAME, BRIDGE_RECONNECTED_EVENT_ID } from '@open-mercato/ui/backend/injection/useAppEvent'

const apiCallMock = jest.fn()
const searchParams = new URLSearchParams()
const translate = (_key: string, fallback?: string) => fallback ?? _key

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => '/backend/staff/time-tracking/support',
  useSearchParams: () => searchParams,
}))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => translate }))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({ useOrganizationScopeVersion: () => 0 }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))
jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  PageBody: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
}))
jest.mock('@open-mercato/ui/backend/DataTable', () => ({ DataTable: () => null }))
jest.mock('../lib/time-tracking-ui/TaskDrawer', () => ({ TaskDrawer: () => null }))
jest.mock('../lib/time-tracking-ui/SupportRequestPanel', () => ({ supportPortalStatusLabel: jest.fn() }))
jest.mock('../lib/time-tracking-ui/CustomerPicker', () => ({ searchCustomers: jest.fn() }))

import SupportTicketsPage from '../backend/staff/time-tracking/support/page'

function emitEvent(id: string) {
  window.dispatchEvent(new CustomEvent(APP_EVENT_DOM_NAME, { detail: { id, payload: {} } }))
}

function listCalls() {
  return apiCallMock.mock.calls.filter(([url]: [string]) => url.startsWith('/api/staff/timesheets/tasks?'))
}

describe('Support Inbox live refresh', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
    apiCallMock.mockResolvedValue({ ok: true, result: { items: [], total: 0 } })
  })

  it('refetches once when the event bridge reconnects after missed ticket events', async () => {
    const view = render(<SupportTicketsPage />)
    await waitFor(() => expect(listCalls()).toHaveLength(1))

    await act(async () => { emitEvent(BRIDGE_RECONNECTED_EVENT_ID) })
    await waitFor(() => expect(listCalls()).toHaveLength(2))

    view.unmount()
    await act(async () => { emitEvent(BRIDGE_RECONNECTED_EVENT_ID) })
    expect(listCalls()).toHaveLength(2)
  })

  it('keeps ticket activity and assignment refreshes while ignoring unrelated staff events', async () => {
    render(<SupportTicketsPage />)
    await waitFor(() => expect(listCalls()).toHaveLength(1))

    await act(async () => { emitEvent('staff.support_ticket.activity_recorded') })
    await waitFor(() => expect(listCalls()).toHaveLength(2))
    await act(async () => { emitEvent('staff.timesheets.time_task.assignee_changed') })
    await waitFor(() => expect(listCalls()).toHaveLength(3))
    await act(async () => { emitEvent('staff.timesheets.time_entry.created') })
    expect(listCalls()).toHaveLength(3)
  })
})
