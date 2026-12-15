/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { OPTIMISTIC_LOCK_CONFLICT_CODE } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { dismissRecordConflict, getRecordConflictForTest } from '@open-mercato/ui/backend/conflicts'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { InboundSourcesDialog } from '../InboundSourcesDialog'

const runMutationMock = jest.fn()

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const dict = require('../../../../i18n/en.json') as Record<string, string>
  const translate = (key: string, fallback?: string, params?: Record<string, string | number>) => {
    const template = dict[key] ?? fallback ?? key
    return params ? template.replace(/\{(\w+)\}/g, (_match, name: string) => String(params[name] ?? '')) : template
  }
  return { useT: () => translate }
})

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: runMutationMock, retryLastMutation: jest.fn() }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  withScopedApiRequestHeaders: jest.fn((_headers: Record<string, string>, run: () => unknown) => run()),
}))

const apiCallMock = apiCall as jest.MockedFunction<typeof apiCall>
const scopedHeadersMock = withScopedApiRequestHeaders as jest.MockedFunction<typeof withScopedApiRequestHeaders>
const flashMock = flash as jest.MockedFunction<typeof flash>

const channel = { id: 'channel-1', providerKey: 'imap', displayName: 'Purchasing' }
const VERSION = '2026-11-01T00:00:00.000Z'

function view(overrides: Record<string, unknown> = {}) {
  return {
    supported: true,
    inboundSources: null,
    effectiveSources: ['INBOX'],
    version: VERSION,
    available: [
      { id: 'INBOX', name: 'INBOX', selectable: true },
      { id: 'Offers', name: 'Offers', selectable: true },
      { id: 'Sent', name: 'Sent', selectable: false, unselectableReason: 'not_inbound' },
    ],
    missing: [],
    providerError: null,
    ...overrides,
  }
}

async function renderDialog(onSaved = jest.fn()) {
  await act(async () => {
    render(<InboundSourcesDialog channel={channel} onClose={jest.fn()} onSaved={onSaved} />)
  })
  await screen.findByLabelText('Offers')
  return onSaved
}

describe('InboundSourcesDialog', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    dismissRecordConflict()
  })

  it('shows the effective selection and the unselectable sources with their reason', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: view() } as never)
    await renderDialog()
    expect(screen.getByLabelText('INBOX')).toHaveAttribute('data-state', 'checked')
    expect(screen.getByLabelText('Offers')).toHaveAttribute('data-state', 'unchecked')
    expect(screen.getByText('Sent — Holds sent or discarded mail')).toBeInTheDocument()
  })

  it('saves the selection with the setting version as the lock header', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: view() } as never)
    runMutationMock.mockImplementation(async ({ operation }: { operation: () => Promise<unknown> }) => {
      await operation()
      return { ok: true, status: 200, result: { inboundSources: ['Offers'] } }
    })
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: {} } as never)
    const onSaved = await renderDialog()
    fireEvent.click(screen.getByLabelText('Offers'))
    fireEvent.click(screen.getByLabelText('INBOX'))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    })
    expect(runMutationMock).toHaveBeenCalledWith(expect.objectContaining({ mutationPayload: { inboundSources: ['Offers'] } }))
    expect(scopedHeadersMock.mock.calls[0][0]).toEqual(expect.objectContaining({ 'x-om-ext-optimistic-lock-expected-updated-at': VERSION }))
    const [url, init] = apiCallMock.mock.calls[1] as [string, RequestInit]
    expect(url).toBe('/api/communication_channels/channels/channel-1/inbound-sources')
    expect(init.method).toBe('PUT')
    expect(JSON.parse(String(init.body))).toEqual({ inboundSources: ['Offers'] })
    expect(onSaved).toHaveBeenCalled()
    expect(flashMock).toHaveBeenCalledWith('Inbound sources saved.', 'success')
  })

  it('sends null when only INBOX is selected', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: view({ inboundSources: ['Offers'], effectiveSources: ['Offers'] }) } as never)
    runMutationMock.mockResolvedValue({ ok: true, status: 200, result: {} })
    await renderDialog()
    fireEvent.click(screen.getByLabelText('Offers'))
    fireEvent.click(screen.getByLabelText('INBOX'))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    })
    expect(runMutationMock).toHaveBeenCalledWith(expect.objectContaining({ mutationPayload: { inboundSources: null } }))
  })

  it('refuses an empty selection without calling the API', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: view() } as never)
    await renderDialog()
    fireEvent.click(screen.getByLabelText('INBOX'))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    })
    expect(runMutationMock).not.toHaveBeenCalled()
    expect(screen.getByText('Select at least one source.')).toBeInTheDocument()
  })

  it('raises the conflict bar on a stale version', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: view() } as never)
    runMutationMock.mockResolvedValue({
      ok: false,
      status: 409,
      result: { error: 'record_modified', code: OPTIMISTIC_LOCK_CONFLICT_CODE, currentUpdatedAt: '2026-11-29T00:00:00.000Z', expectedUpdatedAt: VERSION },
    })
    await renderDialog()
    fireEvent.click(screen.getByLabelText('Offers'))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    })
    await waitFor(() => expect(getRecordConflictForTest()).not.toBeNull())
  })

  it('shows the server message when a save is refused', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: view() } as never)
    runMutationMock.mockResolvedValue({
      ok: false,
      status: 503,
      result: { error: 'Inbound sources are being restored. Try again in a moment.', code: 'inbound_sources_frozen' },
    })
    await renderDialog()
    fireEvent.click(screen.getByLabelText('Offers'))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    })
    expect(screen.getByText('Inbound sources are being restored. Try again in a moment.')).toBeInTheDocument()
    expect(screen.queryByText('Failed to save the inbound sources.')).not.toBeInTheDocument()
  })

  it('marks the rejected source next to its row on a 422', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: view() } as never)
    runMutationMock.mockResolvedValue({
      ok: false,
      status: 422,
      result: {
        error: 'Some selected sources cannot be used.',
        code: 'invalid_inbound_sources',
        fieldErrors: { 'inboundSources.1': 'This folder no longer exists.' },
      },
    })
    await renderDialog()
    fireEvent.click(screen.getByLabelText('Offers'))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    })
    expect(runMutationMock).toHaveBeenCalledWith(expect.objectContaining({ mutationPayload: { inboundSources: ['INBOX', 'Offers'] } }))
    expect(screen.getByText('Some selected sources cannot be used.')).toBeInTheDocument()
    expect(screen.getByText('This folder no longer exists.')).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('Offers'))
    expect(screen.queryByText('This folder no longer exists.')).not.toBeInTheDocument()
  })

  it('lists configured sources that disappeared so they can be cleared', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: view({ inboundSources: ['Offers', 'Gone'], effectiveSources: ['Offers', 'Gone'], missing: ['Gone'] }) } as never)
    await renderDialog()
    expect(screen.getByText('These selected sources are no longer available in the mailbox: Gone. Clear them and save.')).toBeInTheDocument()
    expect(screen.getByLabelText('Gone (unavailable)')).toHaveAttribute('data-state', 'checked')
  })

  it('lets the user clear a selected source that is no longer selectable', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: view({ inboundSources: ['Offers', 'Sent'], effectiveSources: ['Offers', 'Sent'] }) } as never)
    runMutationMock.mockResolvedValue({ ok: true, status: 200, result: {} })
    await renderDialog()
    const stale = screen.getByLabelText('Sent (unavailable)')
    expect(stale).toHaveAttribute('data-state', 'checked')
    expect(screen.queryByText('Sent — Holds sent or discarded mail')).not.toBeInTheDocument()
    fireEvent.click(stale)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    })
    expect(runMutationMock).toHaveBeenCalledWith(expect.objectContaining({ mutationPayload: { inboundSources: ['Offers'] } }))
  })

  it('disables saving when the mailbox cannot be reached', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: view({ available: [], providerError: { code: 'provider_unavailable' } }) } as never)
    await act(async () => {
      render(<InboundSourcesDialog channel={channel} onClose={jest.fn()} onSaved={jest.fn()} />)
    })
    await screen.findByText('The mailbox could not be reached, so the list of sources is unavailable. Try again later.')
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  })

  it('gives disabled unselectable checkboxes an accessible label', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: view() } as never)
    await renderDialog()
    const disabledBox = screen.getByLabelText('Sent — Holds sent or discarded mail')
    expect(disabledBox).toBeDisabled()
  })

  it('ignores a stale load response when switching channels quickly', async () => {
    let resolveFirst!: (value: unknown) => void
    let resolveSecond!: (value: unknown) => void
    apiCallMock
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve }) as never)
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve }) as never)

    const channelA = { id: 'channel-a', providerKey: 'imap', displayName: 'Mailbox A' }
    const channelB = { id: 'channel-b', providerKey: 'imap', displayName: 'Mailbox B' }
    const { rerender } = render(<InboundSourcesDialog channel={channelA} onClose={jest.fn()} onSaved={jest.fn()} />)

    rerender(<InboundSourcesDialog channel={channelB} onClose={jest.fn()} onSaved={jest.fn()} />)

    await act(async () => {
      resolveSecond({
        ok: true,
        status: 200,
        result: view({
          available: [{ id: 'ChannelBOnly', name: 'ChannelBOnly', selectable: true }],
          effectiveSources: ['ChannelBOnly'],
        }),
      })
    })
    await screen.findByLabelText('ChannelBOnly')

    await act(async () => {
      resolveFirst({
        ok: true,
        status: 200,
        result: view({
          available: [{ id: 'ChannelAOnly', name: 'ChannelAOnly', selectable: true }],
          effectiveSources: ['ChannelAOnly'],
        }),
      })
    })
    expect(screen.getByLabelText('ChannelBOnly')).toBeInTheDocument()
    expect(screen.queryByLabelText('ChannelAOnly')).not.toBeInTheDocument()
  })
})
