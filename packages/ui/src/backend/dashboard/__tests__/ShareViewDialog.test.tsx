/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { ShareViewDialog } from '../v2/ShareViewDialog'

type CallResult = { ok: boolean; status: number; result: unknown }
type Route = (url: string, init?: RequestInit) => Promise<CallResult> | CallResult

const sentHeaders: Array<Record<string, string>> = []
let scopedHeaders: Record<string, string> = {}
let route: Route = () => ({ ok: false, status: 500, result: null })
const apiCall = jest.fn((url: string, init?: RequestInit) => {
  if (init?.method === 'PUT') sentHeaders.push({ ...scopedHeaders })
  return Promise.resolve(route(url, init))
})

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (url: string, init?: RequestInit) => apiCall(url, init),
  withScopedApiRequestHeaders: async (headers: Record<string, string>, run: () => Promise<unknown>) => {
    scopedHeaders = headers
    try {
      return await run()
    } finally {
      scopedHeaders = {}
    }
  },
}))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))
jest.mock('@open-mercato/ui/backend/conflicts', () => ({ surfaceRecordConflict: jest.fn(() => false) }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

const dict = {
  'dashboard.v2.share.title': 'Share view {name}',
  'dashboard.v2.share.submit': 'Share',
  'dashboard.v2.edit.cancel': 'Cancel',
  'dashboard.v2.share.users': 'People',
  'dashboard.v2.share.roles': 'Roles',
  'dashboard.v2.share.conflictTitle': 'Someone changed who sees this view',
  'dashboard.v2.share.loadFailed': 'Failed to load sharing settings',
}

const userA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function shareState(version: string, userIds: string[] = [userA]) {
  return { userIds, roleIds: [], everyone: false, isDefault: false, canSetDefault: false, canShareEveryone: false, version }
}

function recipients(url: string): CallResult | null {
  if (url.includes('kind=user') || url.startsWith('/api/auth/users')) {
    return { ok: true, status: 200, result: { items: [{ id: userA, label: 'Ada', email: 'ada@example.com', name: 'Ada' }], total: 1 } }
  }
  if (url.includes('kind=role') || url.startsWith('/api/auth/roles')) return { ok: true, status: 200, result: { items: [], total: 0 } }
  return null
}

beforeEach(() => {
  jest.clearAllMocks()
  sentHeaders.length = 0
})

describe('ShareViewDialog', () => {
  it('sends the loaded recipient version with the save', async () => {
    route = (url, init) => {
      if (init?.method === 'PUT') return { ok: true, status: 200, result: { ok: true, version: '2026-12-10T12:00:00.000Z' } }
      if (url.startsWith('/api/dashboards/views/shares')) return { ok: true, status: 200, result: shareState('2026-12-10T10:00:00.000Z') }
      return recipients(url) ?? { ok: false, status: 404, result: null }
    }
    const onOpenChange = jest.fn()
    renderWithProviders(<ShareViewDialog open presetId="view-1" presetName="Pipeline" onOpenChange={onOpenChange} />, { dict })

    await screen.findByText('Ada')
    fireEvent.click(screen.getByRole('button', { name: 'Share' }))

    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
    expect(sentHeaders).toEqual([{ 'x-om-ext-optimistic-lock-expected-updated-at': '2026-12-10T10:00:00.000Z' }])
  })

  it('keeps the dialog open and surfaces the conflict when the recipients changed meanwhile', async () => {
    jest.mocked(surfaceRecordConflict).mockReturnValue(true)
    route = (url, init) => {
      if (init?.method === 'PUT') {
        return { ok: false, status: 409, result: { error: 'conflict', code: 'optimistic_lock_conflict', currentUpdatedAt: '2026-12-10T11:00:00.000Z', expectedUpdatedAt: '2026-12-10T10:00:00.000Z' } }
      }
      if (url.startsWith('/api/dashboards/views/shares')) return { ok: true, status: 200, result: shareState('2026-12-10T10:00:00.000Z') }
      return recipients(url) ?? { ok: false, status: 404, result: null }
    }
    const onOpenChange = jest.fn()
    renderWithProviders(<ShareViewDialog open presetId="view-1" presetName="Pipeline" onOpenChange={onOpenChange} />, { dict })

    await screen.findByText('Ada')
    fireEvent.click(screen.getByRole('button', { name: 'Share' }))

    await waitFor(() => expect(surfaceRecordConflict).toHaveBeenCalledWith(
      expect.objectContaining({ status: 409 }),
      expect.any(Function),
      expect.objectContaining({ title: 'Someone changed who sees this view' }),
    ))
    expect(onOpenChange).not.toHaveBeenCalled()
  })
})
