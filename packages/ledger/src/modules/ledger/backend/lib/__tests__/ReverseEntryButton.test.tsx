/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

const apiCallMock = jest.fn()
const pushMock = jest.fn()
const flashMock = jest.fn()
const confirmMock = jest.fn()

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: pushMock }) }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => flashMock(...args),
}))
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: (...args: unknown[]) => confirmMock(...args), ConfirmDialogElement: null }),
}))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

import { ReverseEntryButton } from '../ReverseEntryButton'

const ENTRY = { id: 'entry-1', sequenceNumber: 12, organizationId: 'org-a', type: 'NORMAL', referenceType: null }

function renderButton(props: Partial<React.ComponentProps<typeof ReverseEntryButton>> = {}) {
  return renderWithProviders(<ReverseEntryButton entry={ENTRY} disabledReason={null} {...props} />)
}

function button() {
  return screen.getByTestId('journal-entry-reverse-button')
}

beforeEach(() => {
  jest.resetAllMocks()
  confirmMock.mockResolvedValue(true)
})

describe('ReverseEntryButton', () => {
  it('posts the reversal once and opens the new reversal entry', async () => {
    apiCallMock.mockResolvedValue({ ok: true, status: 201, result: { journalEntryId: 'rev-1' } })
    renderButton()

    fireEvent.click(button())

    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/backend/ledger/journal-entries/rev-1'))
    expect(apiCallMock).toHaveBeenCalledWith('/api/ledger/journal-entries/entry-1/reverse', { method: 'POST' }, { fallback: null })
    expect(flashMock).toHaveBeenCalledWith(expect.any(String), 'success')
  })

  it('ignores a second click while the first is in flight', async () => {
    let resolveCall: (value: unknown) => void = () => undefined
    apiCallMock.mockReturnValue(new Promise((resolve) => { resolveCall = resolve }))
    renderButton()

    fireEvent.click(button())
    fireEvent.click(button())
    await waitFor(() => expect(apiCallMock).toHaveBeenCalledTimes(1))
    expect(button()).toBeDisabled()

    await act(async () => {
      resolveCall({ ok: true, status: 201, result: { journalEntryId: 'rev-1' } })
    })
    expect(confirmMock).toHaveBeenCalledTimes(1)
    expect(apiCallMock).toHaveBeenCalledTimes(1)
  })

  it('does nothing when the dialog is cancelled', async () => {
    confirmMock.mockResolvedValue(false)
    renderButton()

    fireEvent.click(button())

    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1))
    expect(apiCallMock).not.toHaveBeenCalled()
    await waitFor(() => expect(button()).not.toBeDisabled())
  })

  it('opens the existing reversal after a 409 that names it', async () => {
    apiCallMock.mockResolvedValue({ ok: false, status: 409, result: { error: 'journal_entry_already_reversed', reversalEntryId: 'rev-0' } })
    renderButton()

    fireEvent.click(button())

    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/backend/ledger/journal-entries/rev-0'))
    expect(flashMock).toHaveBeenCalledWith(expect.stringMatching(/already reversed/i), 'info')
  })

  it.each([
    [409, { error: 'cannot_reverse_reversal' }, /reversal entry; it cannot be reversed/i],
    [422, { error: 'fiscal_period_locked' }, /fiscal period that covers today is locked/i],
    [422, { error: 'no_fiscal_period' }, /no fiscal period covers today/i],
    [400, { error: 'reversal_date_before_original' }, /dated before this entry/i],
    [404, { error: 'journal_entry_not_found' }, /not found in the selected organization/i],
  ])('shows a readable message for %s %o', async (status, body, message) => {
    apiCallMock.mockResolvedValue({ ok: false, status, result: body })
    renderButton()

    fireEvent.click(button())

    await waitFor(() => expect(flashMock).toHaveBeenCalledWith(expect.stringMatching(message), 'error'))
    expect(pushMock).not.toHaveBeenCalled()
  })

  it('warns in the dialog that a module-sourced entry keeps its source document status', async () => {
    confirmMock.mockResolvedValue(false)
    renderButton({ entry: { ...ENTRY, referenceType: 'sales_invoice' } })

    fireEvent.click(button())

    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1))
    const options = confirmMock.mock.calls[0][0] as { text: string; variant: string }
    expect(options.text).toMatch(/does not change the status of the source document/i)
    expect(options.variant).toBe('warning')
  })

  it('has no source document warning for a manual entry', async () => {
    confirmMock.mockResolvedValue(false)
    renderButton()

    fireEvent.click(button())

    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1))
    expect((confirmMock.mock.calls[0][0] as { text: string }).text).not.toMatch(/source document/i)
  })

  it('is disabled with a hint when the entry is already reversed', () => {
    renderButton({ disabledReason: 'already_reversed', reversalSequenceNumber: 13 })

    expect(button()).toBeDisabled()
    expect(screen.getByTestId('journal-entry-reverse-hint')).toHaveTextContent(/#13/)
  })

  it('is disabled with a hint for a reversal entry', () => {
    renderButton({ entry: { ...ENTRY, type: 'REVERSAL', referenceType: 'journal_entry' }, disabledReason: 'is_reversal' })

    expect(button()).toBeDisabled()
    expect(screen.getByTestId('journal-entry-reverse-hint')).toHaveTextContent(/cannot be reversed/i)
  })

  it('keeps the button at its own width when a hint sits below it', () => {
    renderButton({ disabledReason: 'already_reversed', reversalSequenceNumber: 13 })

    expect(screen.getByTestId('journal-entry-reverse')).toHaveClass('flex-col', 'items-start')
  })
})
