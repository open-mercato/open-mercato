/** @jest-environment jsdom */

import * as React from 'react'
import { act, render, screen } from '@testing-library/react'
import ProfileCommunicationChannelsPage from '../page'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'

let renderedTableData: Array<{ id: string; channelType: string }> = []
let capturedSpots: Array<{ spotId: string; context: Record<string, unknown> }> = []
const mockTranslate = (_key: string, fallback?: string) => fallback ?? _key
const mockRouter = { push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }
const mockSearchParams = new URLSearchParams()

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useLocale: () => 'en',
  useT: () => mockTranslate,
}))

jest.mock('next/navigation', () => ({
  useRouter: () => mockRouter,
  useSearchParams: () => mockSearchParams,
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ data }: { data: Array<{ id: string; channelType: string }> }) => {
    renderedTableData = data
    return (
      <div data-testid="channels-table">
        {data.map((row) => (
          <div key={row.id} data-testid={`row-${row.id}`}>{row.channelType}</div>
        ))}
      </div>
    )
  },
}))

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  InjectionSpot: ({ spotId, context }: { spotId: string; context?: Record<string, unknown> }) => {
    capturedSpots.push({ spotId, context: context ?? {} })
    return <div data-testid={`spot-${spotId}`} />
  },
  useInjectionWidgets: () => ({ widgets: [], loading: false, error: null }),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: jest.fn(), retryLastMutation: jest.fn() }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

const apiCallMock = apiCall as jest.MockedFunction<typeof apiCall>

describe('ProfileCommunicationChannelsPage — calendar presentation boundary', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    renderedTableData = []
    capturedSpots = []
  })

  it('filters calendar-only rows out of the table and renders the profile notice injection spot', async () => {
    apiCallMock.mockResolvedValue({
      ok: true,
      result: {
        items: [
          {
            id: 'gmail-1',
            providerKey: 'gmail',
            channelType: 'email',
            displayName: 'Alex Gmail',
            externalIdentifier: 'alex@example.org',
            isPrimary: true,
            visibility: 'private',
            updatedAt: null,
            isActive: true,
            status: 'connected',
            lastError: null,
            pollIntervalSeconds: null,
            lastPolledAt: null,
            pushStatus: 'active',
            pushExpiresAt: null,
            pushExpired: false,
            lastPushError: null,
            supportsRealtimePush: true,
            supportsPushRegistration: true,
            createdAt: null,
          },
          {
            id: 'gcal-1',
            providerKey: 'google_calendar',
            channelType: 'calendar',
            displayName: 'Alex Calendar',
            externalIdentifier: 'alex@example.org',
            isPrimary: false,
            visibility: 'private',
            updatedAt: null,
            isActive: true,
            status: 'requires_reauth',
            lastError: null,
            pollIntervalSeconds: null,
            lastPolledAt: null,
            pushStatus: null,
            pushExpiresAt: null,
            pushExpired: false,
            lastPushError: null,
            supportsRealtimePush: true,
            supportsPushRegistration: true,
            createdAt: null,
          },
        ],
        automaticSyncEnabled: true,
      },
    } as never)

    await act(async () => {
      render(<ProfileCommunicationChannelsPage />)
    })

    expect(renderedTableData.map((r) => r.id)).toEqual(['gmail-1'])
    expect(screen.queryByTestId('row-gcal-1')).not.toBeInTheDocument()
    const noticeSpots = capturedSpots.filter((s) => s.spotId === 'profile:communication-channels:notice')
    expect(noticeSpots.length).toBeGreaterThan(0)
    expect(noticeSpots[noticeSpots.length - 1]?.context).toEqual({ hasCalendarChannels: true })
  })

  it('reports hasCalendarChannels: false when no calendar channels exist', async () => {
    apiCallMock.mockResolvedValue({
      ok: true,
      result: { items: [], automaticSyncEnabled: true },
    } as never)

    await act(async () => {
      render(<ProfileCommunicationChannelsPage />)
    })

    const noticeSpots = capturedSpots.filter((s) => s.spotId === 'profile:communication-channels:notice')
    expect(noticeSpots.length).toBeGreaterThan(0)
    expect(noticeSpots[noticeSpots.length - 1]?.context).toEqual({ hasCalendarChannels: false })
  })
})
