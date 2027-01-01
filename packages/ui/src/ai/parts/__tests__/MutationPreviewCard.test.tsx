/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

jest.mock('../useAiPendingActionPolling', () => ({
  useAiPendingActionPolling: jest.fn(),
}))

jest.mock('../pending-action-api', () => ({
  confirmPendingAction: jest.fn(),
  cancelPendingAction: jest.fn(),
}))

import { useAiPendingActionPolling } from '../useAiPendingActionPolling'
import {
  confirmPendingAction,
  cancelPendingAction,
} from '../pending-action-api'
import { MutationPreviewCard } from '../MutationPreviewCard'
import type { AiPendingActionCardAction } from '../types'

const dict = {
  'ai_assistant.chat.mutation_cards.preview.title': 'Review proposed changes',
  'ai_assistant.chat.mutation_cards.preview.deleteTitle': 'Review proposed deletion',
  'ai_assistant.chat.mutation_cards.preview.operationLabel': 'Operation',
  'ai_assistant.chat.mutation_cards.preview.toolLabel': 'Tool',
  'ai_assistant.chat.mutation_cards.preview.targetLabel': 'Target record',
  'ai_assistant.chat.mutation_cards.preview.batchDeleteSummary': 'Batch deletion',
  'ai_assistant.chat.mutation_cards.preview.batchSummary': 'Batch update',
  'ai_assistant.chat.mutation_cards.preview.batchRecords': 'records',
  'ai_assistant.chat.mutation_cards.preview.confirm': 'Confirm',
  'ai_assistant.chat.mutation_cards.preview.cancel': 'Cancel',
  'ai_assistant.chat.mutation_cards.preview.reviewDetails': 'Review details',
  'ai_assistant.chat.mutation_cards.preview.unavailable': 'This proposal is not available to you.',
  'ai_assistant.chat.mutation_cards.operations.create': 'Create',
  'ai_assistant.chat.mutation_cards.operations.update': 'Update',
  'ai_assistant.chat.mutation_cards.operations.delete': 'Delete',
  'ai_assistant.chat.mutation_cards.diff.fieldHeader': 'Field',
  'ai_assistant.chat.mutation_cards.diff.beforeHeader': 'Before',
  'ai_assistant.chat.mutation_cards.diff.afterHeader': 'After',
  'ai_assistant.chat.mutation_cards.diff.removed': 'Removed',
  'ai_assistant.chat.mutation_cards.diff.empty': 'No field changes for this record.',
  'ai_assistant.chat.mutation_cards.diff.emptyDelete':
    'This action deletes the record, but no field values are available to preview.',
  'ai_assistant.chat.mutation_cards.confirmation.toolFeaturesDeniedTitle': 'Permission required',
  'ai_assistant.chat.mutation_cards.confirmation.staleVersionTitle': 'Re-propose required',
  'ai_assistant.chat.mutation_cards.confirmation.staleVersionBody': 'One or more records changed since this preview was generated.',
  'ai_assistant.chat.mutation_cards.confirmation.invalidStatusTitle': 'Action already resolved',
  'ai_assistant.chat.mutation_cards.confirmation.invalidStatusBody': 'This action has already been confirmed, cancelled, or executed.',
  'ai_assistant.chat.mutation_cards.confirmation.errorTitle': 'Confirm failed',
}

function makeAction(
  overrides: Partial<AiPendingActionCardAction> = {},
): AiPendingActionCardAction {
  return {
    id: 'pa-1',
    agentId: 'customers.account_assistant',
    toolName: 'customers.update_person',
    status: 'pending',
    fieldDiff: [{ field: 'name', before: 'Alice', after: 'Alicia' }],
    records: null,
    failedRecords: null,
    sideEffectsSummary: 'Rename Alice to Alicia',
    attachmentIds: [],
    targetEntityType: 'customers.person',
    targetRecordId: 'p-1',
    recordVersion: '1',
    executionResult: null,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 10_000).toISOString(),
    resolvedAt: null,
    resolvedByUserId: null,
    ...overrides,
  }
}

function installPollingMock(action: AiPendingActionCardAction | null) {
  ;(useAiPendingActionPolling as jest.Mock).mockReturnValue({
    action,
    status: action?.status ?? null,
    isPolling: false,
    error: null,
    refresh: jest.fn().mockResolvedValue(action),
  })
}

describe('MutationPreviewCard', () => {
  beforeEach(() => {
    ;(useAiPendingActionPolling as jest.Mock).mockReset()
    ;(confirmPendingAction as jest.Mock).mockReset()
    ;(cancelPendingAction as jest.Mock).mockReset()
    ;(confirmPendingAction as jest.Mock).mockResolvedValue({
      ok: true,
      data: { ok: true, pendingAction: makeAction({ status: 'confirmed' }) },
    })
    ;(cancelPendingAction as jest.Mock).mockResolvedValue({
      ok: true,
      data: { ok: true, pendingAction: makeAction({ status: 'cancelled' }) },
    })
  })

  it('hides the diff, Confirm and Cancel when the action is unavailable to the viewer', () => {
    ;(useAiPendingActionPolling as jest.Mock).mockReturnValue({
      action: null,
      status: null,
      isPolling: false,
      error: null,
      unavailable: true,
      refresh: jest.fn().mockResolvedValue(null),
    })
    renderWithProviders(
      <MutationPreviewCard
        componentId="mutation-preview-card"
        pendingActionId="pa-foreign"
        payload={{ pendingAction: makeAction() }}
      />,
      { dict },
    )
    expect(screen.queryByText('Alicia')).toBeNull()
    expect(document.querySelector('[data-ai-mutation-preview-meta]')).toBeNull()
    expect(document.querySelector('[data-ai-mutation-preview-body]')).toBeNull()
    expect(document.querySelector('[data-ai-mutation-preview-unavailable]')).not.toBeNull()
    expect(document.querySelector('[data-ai-mutation-preview-confirm]')).toBeNull()
    expect(document.querySelector('[data-ai-mutation-preview-cancel]')).toBeNull()
  })

  it('always displays tool, operation, and target record for update and create proposals', () => {
    installPollingMock(
      makeAction({
        toolName: 'customers.manage_record_comment',
        operation: 'create',
        targetEntityType: 'customers.person',
        targetRecordId: 'person-42',
        fieldDiff: [{ field: 'body', before: null, after: 'Initial note' }],
      }),
    )
    renderWithProviders(
      <MutationPreviewCard componentId="mutation-preview-card" pendingActionId="pa-create" />,
      { dict },
    )

    expect(screen.getByText('Review proposed changes')).toBeInTheDocument()
    expect(document.querySelector('[data-ai-mutation-preview-meta-operation]')?.textContent).toContain('Create')
    expect(document.querySelector('[data-ai-mutation-preview-meta-tool]')?.textContent).toContain(
      'customers.manage_record_comment',
    )
    expect(document.querySelector('[data-ai-mutation-preview-meta-target]')?.textContent).toContain('customers.person')
    expect(document.querySelector('[data-ai-mutation-preview-meta-target]')?.textContent).toContain('person-42')
    expect(screen.getByText('Initial note')).toBeInTheDocument()
  })

  it('renders delete approval cards with deletion title, metadata, removed values, and destructive confirm', () => {
    installPollingMock(
      makeAction({
        toolName: 'customers.manage_record_activity',
        operation: 'delete',
        targetEntityType: 'customers.activity',
        targetRecordId: 'act-99',
        sideEffectsSummary: null,
        fieldDiff: [
          { field: 'activityType', before: 'call', after: null },
          { field: 'subject', before: 'Quarterly review', after: null },
        ],
      }),
    )
    renderWithProviders(
      <MutationPreviewCard componentId="mutation-preview-card" pendingActionId="pa-del" />,
      { dict },
    )

    const host = document.querySelector('[data-ai-mutation-preview]')
    expect(host?.getAttribute('data-ai-mutation-preview-operation')).toBe('delete')
    expect(host?.getAttribute('data-ai-mutation-preview-tool')).toBe('customers.manage_record_activity')
    expect(host?.className).toContain('border-status-error-border')
    expect(screen.getByText('Review proposed deletion')).toBeInTheDocument()
    expect(document.querySelector('[data-ai-mutation-preview-meta-operation]')?.textContent).toContain('Delete')
    expect(document.querySelector('[data-ai-mutation-preview-meta-tool]')?.textContent).toContain(
      'customers.manage_record_activity',
    )
    expect(document.querySelector('[data-ai-mutation-preview-meta-target]')?.textContent).toContain('customers.activity')
    expect(document.querySelector('[data-ai-mutation-preview-meta-target]')?.textContent).toContain('act-99')
    expect(screen.getByText('Quarterly review')).toBeInTheDocument()
    expect(document.querySelectorAll('[data-ai-field-diff-removed="true"]')).toHaveLength(2)
    expect(screen.queryByText('No field changes for this record.')).not.toBeInTheDocument()
  })

  it('shows the tool_features_denied alert after a refused confirm and keeps the preview actions', async () => {
    installPollingMock(makeAction())
    ;(confirmPendingAction as jest.Mock).mockResolvedValue({
      ok: false,
      error: { status: 403, code: 'tool_features_denied', message: 'Forbidden' },
    })
    renderWithProviders(
      <MutationPreviewCard
        componentId="mutation-preview-card"
        pendingActionId="pa-1"
      />,
      { dict },
    )
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => {
      expect(document.querySelector('[data-ai-confirmation-error="tool_features_denied"]')).not.toBeNull()
    })
    expect(screen.getByText('Permission required')).toBeInTheDocument()
    expect(document.querySelector('[data-ai-mutation-preview]')).not.toBeNull()
    expect(document.querySelector('[data-ai-mutation-preview-cancel]')).not.toBeNull()
  })

  it('renders fieldDiff mode with before/after cells', () => {
    installPollingMock(makeAction())
    renderWithProviders(
      <MutationPreviewCard
        componentId="mutation-preview-card"
        pendingActionId="pa-1"
      />,
      { dict },
    )
    expect(screen.getByText('Alice')).toBeInTheDocument()
    expect(screen.getByText('Alicia')).toBeInTheDocument()
    expect(document.querySelector('[data-ai-mutation-preview-mode]')?.getAttribute('data-ai-mutation-preview-mode')).toBe('single')
  })

  it('shows only the comment body edit when the pending action includes an empty dealId', () => {
    const action = makeAction({
      toolName: 'customers.update_comment',
      targetEntityType: 'customers.comment',
      fieldDiff: [
        { field: 'dealId', before: null, after: '' },
        { field: 'body', before: 'old', after: 'new 2' },
      ],
    })
    installPollingMock(action)
    renderWithProviders(
      <MutationPreviewCard componentId="mutation-preview-card" pendingActionId="pa-1" />,
      { dict },
    )

    expect(screen.queryByText('dealId')).not.toBeInTheDocument()
    expect(screen.getByText('old')).toBeInTheDocument()
    expect(screen.getByText('new 2')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeInTheDocument()
    expect(action.fieldDiff).toHaveLength(2)
    expect(confirmPendingAction).not.toHaveBeenCalled()
  })

  it('renders records[] batch mode with count + labels summary', () => {
    installPollingMock(
      makeAction({
        records: [
          { recordId: 'r-1', entityType: 'customers.person', label: 'Alice', fieldDiff: [] },
          { recordId: 'r-2', entityType: 'customers.person', label: 'Bob', fieldDiff: [] },
          { recordId: 'r-3', entityType: 'customers.person', label: 'Chris', fieldDiff: [] },
        ],
      }),
    )
    renderWithProviders(
      <MutationPreviewCard
        componentId="mutation-preview-card"
        pendingActionId="pa-1"
      />,
      { dict },
    )
    expect(screen.getByText('3')).toBeInTheDocument()
    expect(screen.getByText('records')).toBeInTheDocument()
    expect(screen.getByText(/Alice, Bob, Chris/)).toBeInTheDocument()
    expect(document.querySelector('[data-ai-mutation-preview-mode]')?.getAttribute('data-ai-mutation-preview-mode')).toBe('batch')
  })

  it('labels batch deletions as Batch deletion instead of Batch update', () => {
    installPollingMock(
      makeAction({
        toolName: 'customers.bulk_delete_comments',
        operation: 'delete',
        records: [
          {
            recordId: 'c-1',
            entityType: 'customers.customer_comment',
            label: 'Comment 1',
            fieldDiff: [{ field: 'body', before: 'First', after: null }],
          },
          {
            recordId: 'c-2',
            entityType: 'customers.customer_comment',
            label: 'Comment 2',
            fieldDiff: [{ field: 'body', before: 'Second', after: null }],
          },
        ],
      }),
    )
    renderWithProviders(
      <MutationPreviewCard componentId="mutation-preview-card" pendingActionId="pa-batch-del" />,
      { dict },
    )
    expect(screen.getByText('Review proposed deletion')).toBeInTheDocument()
    expect(document.querySelector('[data-ai-mutation-preview-batch-summary]')?.textContent).toContain('Batch deletion')
    expect(document.querySelector('[data-ai-mutation-preview-batch-summary]')?.textContent).not.toContain('Batch update')
  })

  it('Cmd+Enter triggers confirm; Escape triggers cancel', async () => {
    installPollingMock(makeAction())
    renderWithProviders(
      <MutationPreviewCard
        componentId="mutation-preview-card"
        pendingActionId="pa-1"
      />,
      { dict },
    )
    const host = document.querySelector('[data-ai-mutation-preview]') as HTMLElement
    expect(host).not.toBeNull()

    fireEvent.keyDown(host, { key: 'Enter', metaKey: true })
    await waitFor(() => expect(confirmPendingAction).toHaveBeenCalledWith('pa-1', expect.any(Object)))

    // Card flipped to confirming — reinstall mock with fresh action and mount again for Escape.
    ;(confirmPendingAction as jest.Mock).mockClear()
    installPollingMock(makeAction())
    const { unmount } = renderWithProviders(
      <MutationPreviewCard
        componentId="mutation-preview-card"
        pendingActionId="pa-2"
      />,
      { dict },
    )
    const hosts = document.querySelectorAll('[data-ai-mutation-preview]')
    const host2 = hosts[hosts.length - 1] as HTMLElement
    fireEvent.keyDown(host2, { key: 'Escape' })
    await waitFor(() => expect(cancelPendingAction).toHaveBeenCalledWith('pa-2', expect.any(Object)))
    unmount()
  })

  it('does not render Review details when the visible single-record diff is already complete', () => {
    installPollingMock(makeAction())
    renderWithProviders(
      <MutationPreviewCard
        componentId="mutation-preview-card"
        pendingActionId="pa-1"
      />,
      { dict },
    )
    expect(document.querySelector('[data-ai-mutation-preview-details]')).toBeNull()
    expect(screen.queryByRole('button', { name: /Review details/i })).toBeNull()
  })

  it('Review details toggles the expanded batch diff section', async () => {
    installPollingMock(
      makeAction({
        fieldDiff: [],
        records: [
          {
            recordId: 'r-1',
            entityType: 'customers.person',
            label: 'Alice',
            fieldDiff: [{ field: 'name', before: 'Alice', after: 'Alicia' }],
          },
        ],
      }),
    )
    renderWithProviders(
      <MutationPreviewCard
        componentId="mutation-preview-card"
        pendingActionId="pa-1"
      />,
      { dict },
    )
    expect(document.querySelector('[data-ai-mutation-preview-details]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Review details/i }))
    await waitFor(() => {
      expect(document.querySelector('[data-ai-mutation-preview-details]')).not.toBeNull()
    })
    fireEvent.click(screen.getByRole('button', { name: /Review details/i }))
    await waitFor(() => {
      expect(document.querySelector('[data-ai-mutation-preview-details]')).toBeNull()
    })
  })

  it('shows the 412 stale_version refusal with the stale rows when every previewed row changed', async () => {
    installPollingMock(
      makeAction({
        fieldDiff: [],
        records: [
          { recordId: 'prod-a', entityType: 'catalog.product', label: 'Product A', fieldDiff: [] },
          { recordId: 'prod-b', entityType: 'catalog.product', label: 'Product B', fieldDiff: [] },
        ],
      }),
    )
    ;(confirmPendingAction as jest.Mock).mockResolvedValue({
      ok: false,
      error: {
        status: 412,
        code: 'stale_version',
        message: 'All pending records are stale; the model must re-propose the batch.',
        extra: { staleRecords: ['prod-a', 'prod-b'] },
      },
    })
    renderWithProviders(
      <MutationPreviewCard componentId="mutation-preview-card" pendingActionId="pa-1" />,
      { dict },
    )
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => {
      expect(document.querySelector('[data-ai-confirmation-error="stale_version"]')).not.toBeNull()
    })
    expect(document.querySelector('[data-ai-mutation-preview]')).not.toBeNull()
    expect(screen.getByText('Re-propose required')).toBeInTheDocument()
    const staleRows = Array.from(document.querySelectorAll('[data-ai-confirmation-stale-record]'))
    expect(staleRows.map((row) => row.getAttribute('data-ai-confirmation-stale-record'))).toEqual(['prod-a', 'prod-b'])
    expect(screen.getByText('Product A')).toBeInTheDocument()
    expect(screen.getByText('Product B')).toBeInTheDocument()
  })

  it('shows any other confirm error envelope on the preview card', async () => {
    installPollingMock(makeAction())
    ;(confirmPendingAction as jest.Mock).mockResolvedValue({
      ok: false,
      error: { status: 403, code: 'agent_features_denied', message: 'Caller lacks a required feature.' },
    })
    renderWithProviders(
      <MutationPreviewCard componentId="mutation-preview-card" pendingActionId="pa-1" />,
      { dict },
    )
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => {
      expect(document.querySelector('[data-ai-confirmation-error="agent_features_denied"]')).not.toBeNull()
    })
    expect(screen.getByText('Confirm failed')).toBeInTheDocument()
    expect(screen.getByText('Caller lacks a required feature.')).toBeInTheDocument()
  })

  it('disables Cancel and ignores second clicks and Escape while confirm is in flight', async () => {
    let resolveConfirm!: (value: { ok: true; data: { ok: true; pendingAction: AiPendingActionCardAction } }) => void
    const pendingAction = makeAction({ status: 'pending' })
    const refresh = jest.fn().mockResolvedValue(pendingAction)
    ;(useAiPendingActionPolling as jest.Mock).mockReturnValue({
      action: pendingAction,
      status: 'pending',
      isPolling: true,
      error: null,
      refresh,
    })
    ;(confirmPendingAction as jest.Mock).mockReturnValue(
      new Promise((resolve) => {
        resolveConfirm = resolve
      }),
    )

    renderWithProviders(
      <MutationPreviewCard componentId="mutation-preview-card" pendingActionId="pa-1" />,
      { dict },
    )

    const confirmButton = screen.getByRole('button', { name: 'Confirm' })
    const previewCard = document.querySelector('[data-ai-mutation-preview]') as HTMLElement
    // Same-frame duplicate confirm and Escape before React swaps to ConfirmationCard.
    fireEvent.click(confirmButton, { detail: 1 })
    fireEvent.click(confirmButton, { detail: 2 })
    fireEvent.keyDown(previewCard, { key: 'Enter', metaKey: true })
    fireEvent.keyDown(previewCard, { key: 'Escape' })

    const confirmationCard = await waitFor(() => {
      const node = document.querySelector('[data-ai-confirmation-card]') as HTMLElement | null
      expect(node).not.toBeNull()
      return node!
    })
    const cancelButton = document.querySelector('[data-ai-confirmation-cancel]') as HTMLButtonElement
    expect(cancelButton.disabled).toBe(true)

    fireEvent.click(cancelButton, { detail: 2 })
    fireEvent.click(cancelButton, { detail: 1 })
    fireEvent.keyDown(confirmationCard, { key: 'Escape' })

    expect(confirmPendingAction).toHaveBeenCalledTimes(1)
    expect(cancelPendingAction).not.toHaveBeenCalled()

    // Even if the follow-up poll returns a stale pending snapshot, the confirmed
    // response snapshot keeps the card terminal without re-enabling Cancel.
    resolveConfirm({ ok: true, data: { ok: true, pendingAction: makeAction({ status: 'confirmed' }) } })
    await waitFor(() => {
      expect(document.querySelector('[data-ai-mutation-result]')).not.toBeNull()
    })
    expect(document.querySelector('[data-ai-confirmation-cancel]')).toBeNull()
    expect(cancelPendingAction).not.toHaveBeenCalled()
  })

  it('keeps Confirm and Cancel protected while a preview cancel request is in flight', async () => {
    let resolveCancel!: (value: { ok: true; data: { ok: true; pendingAction: AiPendingActionCardAction } }) => void
    installPollingMock(makeAction({ status: 'pending' }))
    ;(cancelPendingAction as jest.Mock).mockReturnValue(
      new Promise((resolve) => {
        resolveCancel = resolve
      }),
    )

    renderWithProviders(
      <MutationPreviewCard componentId="mutation-preview-card" pendingActionId="pa-1" />,
      { dict },
    )

    const cancelButton = screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement
    const confirmButton = screen.getByRole('button', { name: 'Confirm' }) as HTMLButtonElement
    const previewCard = document.querySelector('[data-ai-mutation-preview]') as HTMLElement

    fireEvent.click(cancelButton)
    fireEvent.click(cancelButton)
    fireEvent.click(confirmButton)
    fireEvent.keyDown(previewCard, { key: 'Enter', metaKey: true })

    await waitFor(() => {
      expect(cancelButton.disabled).toBe(true)
      expect(confirmButton.disabled).toBe(true)
    })
    expect(cancelPendingAction).toHaveBeenCalledTimes(1)
    expect(confirmPendingAction).not.toHaveBeenCalled()

    resolveCancel({ ok: true, data: { ok: true, pendingAction: makeAction({ status: 'cancelled' }) } })
    await waitFor(() => {
      expect(cancelButton.disabled).toBe(false)
      expect(confirmButton.disabled).toBe(false)
    })
  })

  it('transitions to the result card on a failed HTTP 200 handler outcome without re-enabling Cancel', async () => {
    const failedAction = makeAction({
      status: 'failed',
      executionResult: { error: { code: 'handler_failed', message: 'Boom' } },
    })
    const pendingAction = makeAction({ status: 'pending' })
    const refresh = jest.fn().mockResolvedValue(pendingAction)
    ;(useAiPendingActionPolling as jest.Mock).mockReturnValue({
      action: pendingAction,
      status: 'pending',
      isPolling: true,
      error: null,
      refresh,
    })
    ;(confirmPendingAction as jest.Mock).mockResolvedValue({
      ok: true,
      data: {
        ok: false,
        pendingAction: failedAction,
        mutationResult: failedAction.executionResult,
      },
    })

    renderWithProviders(
      <MutationPreviewCard componentId="mutation-preview-card" pendingActionId="pa-1" />,
      { dict },
    )
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => {
      expect(document.querySelector('[data-ai-mutation-result]')).not.toBeNull()
    })
    expect(document.querySelector('[data-ai-confirmation-cancel]')).toBeNull()
    expect(cancelPendingAction).not.toHaveBeenCalled()
  })

  it('re-enables Cancel after a failed confirm rewinds to preview', async () => {
    let rejectWithError!: (value: { ok: false; error: { status: number; code: string; message: string } }) => void
    installPollingMock(makeAction({ status: 'pending' }))
    ;(confirmPendingAction as jest.Mock).mockReturnValue(
      new Promise((resolve) => {
        rejectWithError = resolve
      }),
    )

    renderWithProviders(
      <MutationPreviewCard componentId="mutation-preview-card" pendingActionId="pa-1" />,
      { dict },
    )
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    const confirmingCancel = await waitFor(() => {
      const button = document.querySelector('[data-ai-confirmation-cancel]') as HTMLButtonElement | null
      expect(button).not.toBeNull()
      return button!
    })
    expect(confirmingCancel.disabled).toBe(true)

    rejectWithError({
      ok: false,
      error: { status: 412, code: 'schema_drift', message: 'Tool input changed.' },
    })
    const previewCancel = await waitFor(() => {
      const button = document.querySelector('[data-ai-mutation-preview-cancel]') as HTMLButtonElement | null
      expect(button).not.toBeNull()
      return button!
    })
    expect(previewCancel.disabled).toBe(false)
    fireEvent.click(previewCancel)
    await waitFor(() => expect(cancelPendingAction).toHaveBeenCalledTimes(1))
  })

  it('keeps Cancel disabled during a retry when the previous confirm refresh completes', async () => {
    const pendingAction = makeAction({ status: 'pending' })
    const previousRefresh = Promise.withResolvers<AiPendingActionCardAction>()
    const retry = Promise.withResolvers<Awaited<ReturnType<typeof confirmPendingAction>>>()
    const refresh = jest.fn().mockReturnValueOnce(previousRefresh.promise).mockResolvedValue(pendingAction)
    jest.mocked(useAiPendingActionPolling).mockReturnValue({
      action: pendingAction,
      status: 'pending',
      isPolling: true,
      error: null,
      unavailable: false,
      refresh,
    })
    jest.mocked(confirmPendingAction)
      .mockResolvedValueOnce({
        ok: false,
        error: { status: 412, code: 'schema_drift', message: 'Tool input changed.' },
      })
      .mockReturnValueOnce(retry.promise)

    renderWithProviders(
      <MutationPreviewCard componentId="mutation-preview-card" pendingActionId="pa-1" />,
      { dict },
    )
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    const retryButton = await screen.findByRole('button', { name: 'Confirm' })
    expect(refresh).toHaveBeenCalledTimes(1)
    fireEvent.click(retryButton)

    const cancelButton = screen.getByRole('button', { name: 'Cancel' })
    expect(cancelButton).toBeDisabled()
    await act(async () => {
      previousRefresh.resolve(pendingAction)
    })

    expect(cancelButton).toBeDisabled()
    fireEvent.click(cancelButton)
    fireEvent.keyDown(cancelButton, { key: 'Escape' })
    expect(confirmPendingAction).toHaveBeenCalledTimes(2)
    expect(cancelPendingAction).not.toHaveBeenCalled()

    await act(async () => {
      retry.resolve({ ok: true, data: { ok: true, pendingAction: makeAction({ status: 'confirmed' }) } })
    })
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
  })

  it('preserves and displays the localized lost-claim message from confirm across follow-up expired polling', async () => {
    const localizedMessage = 'Ta akcja została już potwierdzona, anulowana lub wykonana.'
    const pendingAction = makeAction({ status: 'pending' })
    const expiredWithoutResult = makeAction({ status: 'expired', executionResult: null })
    const refresh = jest.fn().mockImplementation(async () => {
      jest.mocked(useAiPendingActionPolling).mockReturnValue({
        action: expiredWithoutResult,
        status: 'expired',
        isPolling: false,
        error: null,
        unavailable: false,
        refresh,
      })
      return expiredWithoutResult
    })
    jest.mocked(useAiPendingActionPolling).mockReturnValue({
      action: pendingAction,
      status: 'pending',
      isPolling: true,
      error: null,
      unavailable: false,
      refresh,
    })
    jest.mocked(confirmPendingAction).mockResolvedValueOnce({
      ok: true,
      data: {
        ok: false,
        pendingAction: expiredWithoutResult,
        mutationResult: { error: { code: 'invalid_status', message: localizedMessage } },
      },
    })

    renderWithProviders(
      <MutationPreviewCard componentId="mutation-preview-card" pendingActionId="pa-1" />,
      { dict },
    )
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => {
      expect(document.querySelector('[data-ai-mutation-result="already-resolved"]')).not.toBeNull()
    })
    expect(screen.getByText('Action already resolved')).toBeInTheDocument()
    expect(screen.getByText(localizedMessage)).toBeInTheDocument()
    expect(document.querySelector('[data-ai-mutation-result-fix]')).toBeNull()
  })

  it('flips immediately to the winning pendingAction when preview cancel loses with 409 invalid_status', async () => {
    installPollingMock(makeAction({ status: 'pending' }))
    jest.mocked(cancelPendingAction).mockResolvedValueOnce({
      ok: false,
      error: {
        status: 409,
        code: 'invalid_status',
        message: 'Pending action is in status "confirmed"; expected "pending".',
        extra: { pendingAction: makeAction({ status: 'confirmed' }) },
      },
    })

    renderWithProviders(
      <MutationPreviewCard componentId="mutation-preview-card" pendingActionId="pa-1" />,
      { dict },
    )
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => {
      expect(document.querySelector('[data-ai-mutation-result="success"]')).not.toBeNull()
    })
    expect(screen.queryByText(/Illegal AiPendingAction/)).toBeNull()
  })

  it('switches to ConfirmationCard with disabled Cancel when preview cancel loses to executing', async () => {
    installPollingMock(makeAction({ status: 'pending' }))
    jest.mocked(cancelPendingAction).mockResolvedValueOnce({
      ok: false,
      error: {
        status: 409,
        code: 'invalid_status',
        message: 'Pending action is in status "executing"; expected "pending".',
        extra: { pendingAction: makeAction({ status: 'executing' }) },
      },
    })

    renderWithProviders(
      <MutationPreviewCard componentId="mutation-preview-card" pendingActionId="pa-1" />,
      { dict },
    )
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => {
      expect(document.querySelector('[data-ai-confirmation-status="executing"]')).not.toBeNull()
    })
    expect(document.querySelector('[data-ai-confirmation-error="invalid_status"]')).not.toBeNull()
    const cancelButton = document.querySelector('[data-ai-confirmation-cancel]') as HTMLButtonElement
    expect(cancelButton.disabled).toBe(true)
  })
})
