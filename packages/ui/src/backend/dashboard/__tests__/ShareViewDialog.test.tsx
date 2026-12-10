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
  'dashboard.v2.share.searchUsers': 'Search people',
  'dashboard.v2.share.searchRoles': 'Search roles',
  'dashboard.v2.share.showMore': 'Show more',
  'dashboard.v2.share.noMatches': 'No matches',
  'dashboard.v2.share.recipientsFailed': 'Could not load this list',
  'dashboard.v2.share.retry': 'Try again',
}

const userA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function shareState(version: string, userIds: string[] = [userA]) {
  return { userIds, roleIds: [], everyone: false, isDefault: false, canSetDefault: false, canShareEveryone: false, version }
}

function recipients(url: string): CallResult | null {
  if (url.includes('kind=user')) return { ok: true, status: 200, result: { items: [{ id: userA, label: 'Ada', sublabel: 'ada@example.com' }], total: 1 } }
  if (url.includes('kind=role')) return { ok: true, status: 200, result: { items: [], total: 0 } }
  return null
}

function person(index: number) {
  const id = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
  return { id, label: `Person ${index}`, sublabel: null }
}

function recipientUrls(): string[] {
  return apiCall.mock.calls.map(([url]) => url).filter((url) => url.startsWith('/api/dashboards/views/share-recipients'))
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

  it('looks recipients up through the dashboards endpoint, never the user and role admin lists', async () => {
    route = (url) => {
      if (url.startsWith('/api/dashboards/views/shares')) return { ok: true, status: 200, result: shareState('2026-12-10T10:00:00.000Z', []) }
      return recipients(url) ?? { ok: false, status: 404, result: null }
    }
    renderWithProviders(<ShareViewDialog open presetId="view-1" presetName="Pipeline" onOpenChange={jest.fn()} />, { dict })

    await screen.findByText('Ada')
    expect(apiCall.mock.calls.some(([url]) => url.startsWith('/api/auth/'))).toBe(false)
    expect(recipientUrls()).toEqual(expect.arrayContaining([
      '/api/dashboards/views/share-recipients?kind=user&page=1',
      '/api/dashboards/views/share-recipients?kind=role&page=1',
    ]))
  })

  it('searches, pages and keeps selected recipients from other pages visible', async () => {
    const selectedElsewhere = person(99)
    route = (url) => {
      if (url.startsWith('/api/dashboards/views/shares')) return { ok: true, status: 200, result: shareState('2026-12-10T10:00:00.000Z', [selectedElsewhere.id]) }
      if (url.includes('kind=role')) return { ok: true, status: 200, result: { items: [], total: 0 } }
      if (url.includes('ids=')) return { ok: true, status: 200, result: { items: [selectedElsewhere], total: 1 } }
      if (url.includes('q=Per')) return { ok: true, status: 200, result: { items: [person(7)], total: 1 } }
      if (url.includes('page=2')) return { ok: true, status: 200, result: { items: [person(21)], total: 21 } }
      return { ok: true, status: 200, result: { items: Array.from({ length: 20 }, (_, index) => person(index + 1)), total: 21 } }
    }
    renderWithProviders(<ShareViewDialog open presetId="view-1" presetName="Pipeline" onOpenChange={jest.fn()} />, { dict })

    expect(await screen.findByText('Person 99')).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: /Person 99/ })).toBeChecked()
    fireEvent.click(await screen.findByRole('button', { name: 'Show more' }))
    expect(await screen.findByText('Person 21')).toBeInTheDocument()
    expect(screen.getByText('Person 1')).toBeInTheDocument()

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search people' }), { target: { value: 'Per' } })
    expect(await screen.findByText('Person 7')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByText('Person 1')).not.toBeInTheDocument())
    expect(screen.getByText('Person 99')).toBeInTheDocument()
  })

  it('shows a failed recipient lookup as an error with a retry instead of an empty list', async () => {
    let failing = true
    route = (url) => {
      if (url.startsWith('/api/dashboards/views/shares')) return { ok: true, status: 200, result: shareState('2026-12-10T10:00:00.000Z', []) }
      if (url.includes('kind=user') && failing) return { ok: false, status: 500, result: { error: 'boom' } }
      return recipients(url) ?? { ok: false, status: 404, result: null }
    }
    renderWithProviders(<ShareViewDialog open presetId="view-1" presetName="Pipeline" onOpenChange={jest.fn()} />, { dict })

    expect(await screen.findByText('Could not load this list')).toBeInTheDocument()
    failing = false
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Ada')).toBeInTheDocument()
    expect(screen.queryByText('Could not load this list')).not.toBeInTheDocument()
  })
})
