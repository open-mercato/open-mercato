/**
 * @jest-environment jsdom
 */

// Regression for https://github.com/open-mercato/open-mercato/issues/4980 — the
// "Push" column read `providerKey === 'gmail'`, so every other provider rendered
// "Polling only" no matter what its adapter declared, and "Poll now" stayed
// clickable for channels the poll worker skips by definition.

import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import ProfileCommunicationChannelsPage from '../page'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'

type ChannelRow = {
  id: string
  providerKey: string
  channelType: string
  displayName: string
  externalIdentifier: string | null
  isPrimary: boolean
  visibility: 'private' | 'shared'
  updatedAt: string | null
  isActive: boolean
  status: string
  lastError: string | null
  pollIntervalSeconds: number | null
  lastPolledAt: string | null
  pushStatus: string | null
  pushExpiresAt: string | null
  pushExpired: boolean
  lastPushError: { code: string | null; message: string | null; at: string | null } | null
  supportsRealtimePush: boolean
  supportsPushRegistration: boolean
  createdAt: string | null
}

let capturedColumns: ColumnDef<ChannelRow>[] = []
let capturedRowActions: ((row: ChannelRow) => React.ReactNode) | null = null

// Resolve against the real English dictionary rather than the inline fallbacks:
// production `t()` is `dict[key] ?? fallback`, so a fallback-first stub would
// assert copy no user ever sees and would hide a key that resolves to the wrong
// string. Stable identity matters too — the page's channel-loading effect
// depends on `t`, so a fresh function per render would re-fire it forever.
jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const dict = require('../../../../i18n/en.json') as Record<string, string>
  const translate = (key: string, fallback?: string) => dict[key] ?? fallback ?? key
  return { useLocale: () => 'en', useT: () => translate }
})

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: (props: {
    columns: ColumnDef<ChannelRow>[]
    rowActions?: (row: ChannelRow) => React.ReactNode
  }) => {
    capturedColumns = props.columns
    // The per-row menu is passed as DataTable's `rowActions` prop, not as a
    // column, so that the real table can merge injected row actions into it.
    capturedRowActions = props.rowActions ?? null
    return <div data-testid="data-table-mock" />
  },
}))

// `ConnectChannelMenu` (the header's connect dropdown, #5595) reads the spot's
// widgets through `useInjectionWidgets`; with none injected it renders nothing,
// which is what this push-column suite assumes.
jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  InjectionSpot: () => null,
  useInjectionWidgets: () => ({ widgets: [], loading: false, error: null }),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: ({ operation }: { operation: () => unknown }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

const apiCallMock = apiCall as jest.MockedFunction<typeof apiCall>

function buildRow(overrides: Partial<ChannelRow>): ChannelRow {
  return {
    id: 'channel-1',
    providerKey: 'discord',
    channelType: 'chat',
    displayName: 'OM QA Test (Discord)',
    externalIdentifier: null,
    isPrimary: false,
    visibility: 'private',
    updatedAt: null,
    isActive: true,
    status: 'connected',
    lastError: null,
    pollIntervalSeconds: null,
    lastPolledAt: null,
    pushStatus: null,
    pushExpiresAt: null,
    pushExpired: false,
    lastPushError: null,
    supportsRealtimePush: true,
    supportsPushRegistration: false,
    createdAt: null,
    ...overrides,
  }
}

function findColumn(columnId: string) {
  return capturedColumns.find(
    (candidate) =>
      (candidate as { id?: string }).id === columnId ||
      (candidate as { accessorKey?: string }).accessorKey === columnId,
  )
}

function renderCell(columnId: string, row: ChannelRow) {
  const column = capturedColumns.find(
    (candidate) =>
      (candidate as { id?: string }).id === columnId ||
      (candidate as { accessorKey?: string }).accessorKey === columnId,
  )
  if (!column || typeof column.cell !== 'function') {
    throw new Error(`[internal] column "${columnId}" has no cell renderer`)
  }
  const cell = column.cell as (context: { row: { original: ChannelRow } }) => React.ReactNode
  return render(<>{cell({ row: { original: row } })}</>)
}

/**
 * Renders the `actions` cell and opens its menu. `RowActions` only mounts its
 * items once open, so every menu assertion has to go through the trigger.
 */
function openRowActions(row: ChannelRow) {
  if (!capturedRowActions) throw new Error('[internal] DataTable received no rowActions prop')
  render(<>{capturedRowActions(row)}</>)
  fireEvent.click(screen.getByRole('button', { name: 'Open actions' }))
}

function menuItemNames(): string[] {
  return screen.getAllByRole('menuitem').map((item) => item.textContent?.trim() ?? '')
}

async function mountPage(items: ChannelRow[] = []) {
  capturedColumns = []
  capturedRowActions = null
  apiCallMock.mockResolvedValue({ ok: true, result: { items } } as never)
  await act(async () => {
    render(<ProfileCommunicationChannelsPage />)
  })
  await waitFor(() => expect(capturedColumns.length).toBeGreaterThan(0))
}

it('explains mailbox sync and offers the history import path for a connected Gmail account', async () => {
  const channel = buildRow({ providerKey: 'gmail', channelType: 'email', supportsRealtimePush: false })
  await mountPage([channel])

  expect(screen.getByText(/Email sync brings in new messages from CRM contacts/)).toHaveTextContent(
    'To bring in older email, choose “Import history” in the mailbox actions.',
  )
  openRowActions(channel)
  expect(screen.getByRole('menuitem', { name: 'Import history' })).toBeVisible()
})

describe('profile communication channels — push column and poll action', () => {
  beforeEach(async () => {
    jest.clearAllMocks()
    await mountPage()
  })

  it('explains polling failures even while the mailbox remains connected', () => {
    renderCell('status', buildRow({
      providerKey: 'gmail',
      channelType: 'email',
      lastError: 'Gmail API GET /gmail/v1/users/me/history timed out',
    }))

    expect(screen.getByText('Connected')).toBeVisible()
    expect(screen.getByText('The mailbox did not respond in time.')).toBeVisible()
  })

  it('shows a disabled provider API without exposing raw diagnostics', () => {
    renderCell('status', buildRow({
      providerKey: 'gmail',
      channelType: 'email',
      status: 'error',
      lastError: 'Gmail API has not been used in project 123456789 before or it is disabled.',
    }))

    expect(screen.getByText('The provider API is disabled. Enable it in the provider settings.')).toBeVisible()
    expect(screen.queryByText(/123456789/)).not.toBeInTheDocument()
  })

  it('titles the column "Push", not the "Push active" status string', () => {
    // The header used to share `push.status.active` with the status tag, so it
    // rendered "Push active" above rows that said "Polling only".
    expect(findColumn('pushStatus')?.header).toBe('Push')
  })

  it('labels a push-driven channel as push-driven, not "Polling only"', () => {
    renderCell('pushStatus', buildRow({}))

    expect(screen.getByText('Push-driven')).toBeInTheDocument()
    expect(screen.queryByText('Polling only')).not.toBeInTheDocument()
  })

  it('surfaces a broken push connection without offering a registration it cannot do', () => {
    renderCell(
      'pushStatus',
      buildRow({ pushStatus: 'failed', lastPushError: { code: '4014', message: 'Disallowed intent', at: null } }),
    )

    expect(screen.getByText('Push connection failed')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Re-register push' })).not.toBeInTheDocument()
  })

  it('keeps "Polling only" for a hub-polled provider without push registration', () => {
    renderCell(
      'pushStatus',
      buildRow({ providerKey: 'imap', supportsRealtimePush: false, supportsPushRegistration: false }),
    )

    expect(screen.getByText('Polling only')).toBeInTheDocument()
  })

  it('keeps the Gmail re-register affordance intact, now in the row actions menu', () => {
    const gmail = buildRow({
      providerKey: 'gmail',
      supportsRealtimePush: false,
      supportsPushRegistration: true,
    })
    renderCell('pushStatus', gmail)

    // Gmail is hub-polled, so "Polling only" is the truthful idle label there.
    // The Push column is status-only now, so the action is not beside it.
    expect(screen.getByText('Polling only')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Re-register push' })).not.toBeInTheDocument()

    openRowActions(gmail)
    expect(screen.getByRole('menuitem', { name: 'Re-register push' })).toBeInTheDocument()
  })

  // Regression for https://github.com/open-mercato/open-mercato/issues/8943 — an
  // expired Gmail watch still stores pushStatus 'active', which rendered "Push
  // active" and hid the only action that recovers it.
  it('shows an expired Gmail watch as expired and offers to re-register it', () => {
    const expired = buildRow({
      providerKey: 'gmail',
      supportsRealtimePush: false,
      supportsPushRegistration: true,
      pushStatus: 'active',
      pushExpiresAt: '2026-08-27T12:40:11.000Z',
      pushExpired: true,
    })
    renderCell('pushStatus', expired)

    expect(screen.getByText('Push expired — re-register to resume delivery')).toBeInTheDocument()
    expect(screen.queryByText('Push active')).not.toBeInTheDocument()

    openRowActions(expired)
    expect(screen.getByRole('menuitem', { name: 'Re-register push' })).toBeInTheDocument()
  })

  // Regression for https://github.com/open-mercato/open-mercato/issues/9802 — the
  // computed Push column fell back to DataTable's 150px truncation, clipping the
  // long expired/failed tags mid-word with no tooltip.
  it('opts the Push column out of truncation so long tags wrap instead of clipping', () => {
    expect(findColumn('pushStatus')?.meta).toMatchObject({ truncate: false })

    const { unmount } = renderCell(
      'pushStatus',
      buildRow({
        providerKey: 'gmail',
        supportsRealtimePush: false,
        supportsPushRegistration: true,
        pushStatus: 'active',
        pushExpired: true,
      }),
    )
    expect(
      screen.getByText('Push expired — re-register to resume delivery').closest('[data-slot="tag"]'),
    ).toHaveClass('max-w-60', 'h-auto', 'min-h-6', 'whitespace-normal')
    unmount()

    renderCell(
      'pushStatus',
      buildRow({
        providerKey: 'gmail',
        supportsRealtimePush: false,
        supportsPushRegistration: true,
        pushStatus: 'failed',
      }),
    )
    expect(screen.getByText('Push failed — using polling').closest('[data-slot="tag"]')).toHaveClass('max-w-60', 'h-auto', 'min-h-6', 'whitespace-normal')
  })

  it('keeps a live Gmail watch as "Push active" without a re-register action', () => {
    const live = buildRow({
      providerKey: 'gmail',
      supportsRealtimePush: false,
      supportsPushRegistration: true,
      pushStatus: 'active',
      pushExpiresAt: '2099-01-01T00:00:00.000Z',
      pushExpired: false,
    })
    renderCell('pushStatus', live)

    expect(screen.getByText('Push active')).toBeInTheDocument()

    openRowActions(live)
    expect(screen.queryByRole('menuitem', { name: 'Re-register push' })).not.toBeInTheDocument()
  })

  it('does not claim polling for a registerable push provider that the hub never polls', () => {
    // A provider that both declares realtimePush and can register push has no
    // polling fallback at all — the idle state must not say "Polling only".
    const webhook = buildRow({
      providerKey: 'future-webhook',
      supportsRealtimePush: true,
      supportsPushRegistration: true,
    })
    renderCell('pushStatus', webhook)

    expect(screen.getByText('Push not registered')).toBeInTheDocument()
    expect(screen.queryByText('Polling only')).not.toBeInTheDocument()

    openRowActions(webhook)
    expect(screen.getByRole('menuitem', { name: 'Re-register push' })).toBeInTheDocument()
  })

  it('omits "Poll now" for a push-driven channel and keeps the reason visible', () => {
    const pushDriven = buildRow({})
    openRowActions(pushDriven)

    // `RowActionItem` has no disabled state, so an impossible action is absent
    // rather than greyed out.
    expect(screen.queryByRole('menuitem', { name: /Poll now/ })).not.toBeInTheDocument()

    // The explanation the disabled button used to carry must not be lost — it
    // now rides on the Push column's status tag.
    renderCell('pushStatus', pushDriven)
    expect(screen.getByTitle(/polling does not apply/i)).toBeInTheDocument()
  })

  it('offers "Poll now" for a hub-polled channel', () => {
    openRowActions(
      buildRow({ providerKey: 'imap', supportsRealtimePush: false, pollIntervalSeconds: 300 }),
    )

    expect(screen.getByRole('menuitem', { name: 'Poll now' })).toBeInTheDocument()
  })

  it('labels the poll action "Retry" on a channel in error', () => {
    openRowActions(
      buildRow({ providerKey: 'imap', supportsRealtimePush: false, status: 'error' }),
    )

    expect(screen.getByRole('menuitem', { name: 'Retry' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Poll now' })).not.toBeInTheDocument()
  })
})

describe('profile communication channels — row actions menu', () => {
  beforeEach(async () => {
    jest.clearAllMocks()
    await mountPage()
  })

  it('collapses every per-row action into DataTable’s own actions cell', () => {
    for (const removed of ['importHistory', 'pollNow', 'disconnect']) {
      expect(findColumn(removed)).toBeUndefined()
    }
    // Handed to DataTable as `rowActions`, never as a hand-rolled column — that
    // is what lets the table merge row actions injected by other modules into
    // this same menu instead of rendering a second one.
    expect(findColumn('actions')).toBeUndefined()
    expect(capturedRowActions).toBeInstanceOf(Function)
  })

  it('offers Disconnect on a connected channel and marks it destructive', () => {
    openRowActions(buildRow({}))

    const disconnect = screen.getByRole('menuitem', { name: 'Disconnect' })
    expect(disconnect).toBeInTheDocument()
    expect(disconnect.className).toMatch(/text-destructive/)
  })

  it('uses the non-deleting disconnect operation for a connected channel', async () => {
    openRowActions(buildRow({ visibility: 'shared' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Disconnect' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect', exact: true }))

    await waitFor(() => expect(apiCallMock).toHaveBeenCalledWith(
      '/api/communication_channels/channels/channel-1/disconnect', { method: 'POST' },
    ))
  })

  it('offers separate removal on a disconnected channel', async () => {
    openRowActions(buildRow({ status: 'disconnected', isActive: false }))
    expect(screen.queryByRole('menuitem', { name: 'Disconnect' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove channel' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Remove channel' }))

    await waitFor(() => expect(apiCallMock).toHaveBeenCalledWith(
      '/api/communication_channels/channels/channel-1', { method: 'DELETE' },
    ))
  })

  it('omits "Set as primary" on a channel that already is primary', () => {
    openRowActions(buildRow({ isPrimary: true }))

    expect(screen.queryByRole('menuitem', { name: 'Set as primary' })).not.toBeInTheDocument()
  })

  it('omits "Set as primary" on a disconnected channel', () => {
    openRowActions(buildRow({ status: 'disconnected', isActive: false }))

    expect(screen.queryByRole('menuitem', { name: 'Set as primary' })).not.toBeInTheDocument()
  })

  it.each(['connected', 'requires_reauth', 'error'])('offers "Set as primary" on a %s channel', (status) => {
    openRowActions(buildRow({ status }))

    expect(screen.getByRole('menuitem', { name: 'Set as primary' })).toBeInTheDocument()
  })

  it('offers "Share with team" on a private email channel', () => {
    openRowActions(buildRow({ channelType: 'email', visibility: 'private' }))

    expect(screen.getByRole('menuitem', { name: 'Share with team' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Make private' })).not.toBeInTheDocument()
  })

  it('offers "Make private" on a shared email channel', () => {
    openRowActions(buildRow({ channelType: 'email', visibility: 'shared' }))

    expect(screen.getByRole('menuitem', { name: 'Make private' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Share with team' })).not.toBeInTheDocument()
  })

  it('omits the share flip on a non-email channel', () => {
    // Only email ingestion writes customer_interactions, so sharing a chat or
    // push channel would flash success while changing nothing observable.
    openRowActions(buildRow({ channelType: 'chat' }))

    expect(screen.queryByRole('menuitem', { name: 'Share with team' })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Make private' })).not.toBeInTheDocument()
  })

  it('offers Import history only for a connected, active email channel', () => {
    openRowActions(buildRow({ channelType: 'email', isActive: true, status: 'connected' }))
    expect(screen.getByRole('menuitem', { name: 'Import history' })).toBeInTheDocument()
  })

  it('omits Import history on a channel that is not connected', () => {
    openRowActions(buildRow({ channelType: 'email', isActive: true, status: 'requires_reauth' }))

    expect(screen.queryByRole('menuitem', { name: 'Import history' })).not.toBeInTheDocument()
    // The row still explains itself through the Status column.
    expect(menuItemNames()).toContain('Disconnect')
  })
})
