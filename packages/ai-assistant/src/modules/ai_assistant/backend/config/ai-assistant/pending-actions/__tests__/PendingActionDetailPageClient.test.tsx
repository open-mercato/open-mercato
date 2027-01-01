/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import en from '../../../../../i18n/en.json'
import pl from '../../../../../i18n/pl.json'
import { NO_RESOLVER_SIDE_EFFECTS_MESSAGE } from '../../../../../lib/pending-action-types'
import { PendingActionDetailPageClient } from '../[id]/PendingActionDetailPageClient'

const apiCallMock = jest.fn()
const runMutationMock = jest.fn()
const retryLastMutationMock = jest.fn()
const flashMock = jest.fn()
const refreshBadgeMock = jest.fn()

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: (input: { operation: () => Promise<unknown> }) => runMutationMock(input),
    retryLastMutation: retryLastMutationMock,
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => flashMock(...args),
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/detail/LoadingMessage'),
  ...jest.requireActual('@open-mercato/ui/backend/detail/ErrorMessage'),
  ...jest.requireActual('@open-mercato/ui/backend/detail/RecordNotFoundState'),
}))

jest.mock('../../../../../components/pending-actions/pendingActionsNavBadge', () => ({
  refreshPendingActionsNavBadge: (...args: unknown[]) => refreshBadgeMock(...args),
}))

const dict = en as Record<string, string>
const ACTION_ID = '11111111-1111-4111-8111-111111111111'
const DETAIL_URL = `/api/ai_assistant/ai/actions/${ACTION_ID}`

function makeAction(overrides: Record<string, unknown> = {}) {
  return {
    id: ACTION_ID,
    agentId: 'ai_assistant.raw_tool',
    toolName: 'catalog.update_product',
    status: 'pending',
    fieldDiff: [{ field: 'title', before: 'Old title', after: 'New title' }],
    records: null,
    failedRecords: null,
    sideEffectsSummary: null,
    attachmentIds: [],
    targetEntityType: 'catalog.product',
    targetRecordId: 'prod-1',
    recordVersion: null,
    queueMode: 'inline',
    executionResult: null,
    createdAt: '2026-10-22T10:00:00.000Z',
    expiresAt: '2026-10-22T10:15:00.000Z',
    resolvedAt: null,
    resolvedByUserId: null,
    channel: 'mcp',
    requester: { userId: null, apiKeyId: '33333333-3333-4333-8333-333333333333' },
    ...overrides,
  }
}

type Responder = (url: string, init?: RequestInit) => { ok: boolean; status: number; result: unknown }

function respondWith(responder: Responder) {
  apiCallMock.mockImplementation(async (url: string, init?: RequestInit) => responder(url, init))
}

function postedCalls() {
  return apiCallMock.mock.calls.filter((call) => (call[1] as RequestInit | undefined)?.method === 'POST')
}

describe('PendingActionDetailPageClient', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
    runMutationMock.mockReset()
    flashMock.mockReset()
    refreshBadgeMock.mockReset()
    runMutationMock.mockImplementation((input: { operation: () => Promise<unknown> }) => input.operation())
  })

  it('renders the diff and the request metadata', async () => {
    respondWith(() => ({ ok: true, status: 200, result: makeAction({ operation: 'update' }) }))
    renderWithProviders(<PendingActionDetailPageClient id={ACTION_ID} />, { dict })

    expect(await screen.findByText('New title')).toBeTruthy()
    expect(screen.getByText('Old title')).toBeTruthy()
    expect(document.querySelector('[data-pending-action-operation]')?.textContent).toContain(
      dict['ai_assistant.chat.mutation_cards.operations.update'],
    )
    expect(screen.getByText(dict['ai_assistant.pendingActions.channel.mcp'])).toBeTruthy()
    expect(screen.getByText('API key 33333333')).toBeTruthy()
    expect(String(apiCallMock.mock.calls[0][0])).toBe(DETAIL_URL)
  })

  it('renders delete operation metadata and removed field values on the detail page', async () => {
    respondWith(() => ({
      ok: true,
      status: 200,
      result: makeAction({
        toolName: 'customers.manage_record_comment',
        operation: 'delete',
        targetEntityType: 'customers.customer_comment',
        targetRecordId: 'comment-7',
        fieldDiff: [
          { field: 'body', before: 'Legacy note to remove', after: null },
          { field: 'entityId', before: 'person-7', after: null },
        ],
      }),
    }))
    renderWithProviders(<PendingActionDetailPageClient id={ACTION_ID} />, { dict })

    expect(await screen.findByText('Legacy note to remove')).toBeTruthy()
    expect(document.querySelector('[data-pending-action-operation]')?.textContent).toContain(
      dict['ai_assistant.chat.mutation_cards.operations.delete'],
    )
    expect(document.querySelectorAll('[data-ai-field-diff-removed="true"]')).toHaveLength(2)
    expect(screen.queryByText(dict['ai_assistant.chat.mutation_cards.diff.empty'])).toBeNull()
  })

  it('shows a localized fallback and the provided parameter names for a previewless action', async () => {
    respondWith(() => ({
      ok: true,
      status: 200,
      result: makeAction({
        fieldDiff: [],
        sideEffectsSummary: NO_RESOLVER_SIDE_EFFECTS_MESSAGE,
        providedParameterNames: ['productId', 'patch'],
      }),
    }))
    renderWithProviders(<PendingActionDetailPageClient id={ACTION_ID} />, { dict: pl })

    expect(await screen.findByText(pl['ai_assistant.pendingActions.detail.previewUnavailable'])).toBeTruthy()
    expect(screen.getByText(pl['ai_assistant.pendingActions.detail.providedParameters'])).toBeTruthy()
    expect(screen.getByText('productId, patch')).toBeTruthy()
    expect(screen.queryByText(NO_RESOLVER_SIDE_EFFECTS_MESSAGE)).toBeNull()
  })

  it('approves through the guarded mutation and the confirm endpoint', async () => {
    respondWith((url) =>
      url.endsWith('/confirm')
        ? { ok: true, status: 200, result: { ok: true, pendingAction: makeAction({ status: 'confirmed' }) } }
        : { ok: true, status: 200, result: makeAction() },
    )
    renderWithProviders(<PendingActionDetailPageClient id={ACTION_ID} />, { dict })
    const approve = await screen.findByText(dict['ai_assistant.pendingActions.actions.approve'])

    await act(async () => {
      fireEvent.click(approve)
    })

    await waitFor(() => expect(runMutationMock).toHaveBeenCalledTimes(1))
    const mutationInput = runMutationMock.mock.calls[0][0] as { context: Record<string, unknown> }
    expect(typeof mutationInput.context.retryLastMutation).toBe('function')
    expect(postedCalls().map((call) => call[0])).toEqual([`${DETAIL_URL}/confirm`])
    await waitFor(() =>
      expect(flashMock).toHaveBeenCalledWith(dict['ai_assistant.pendingActions.flash.approved'], 'success'),
    )
    expect(refreshBadgeMock).toHaveBeenCalled()
  })

  it('maps a recheck failure code to a translated flash error', async () => {
    respondWith((url) =>
      url.endsWith('/confirm')
        ? { ok: false, status: 412, result: { error: 'Record changed', code: 'stale_version' } }
        : { ok: true, status: 200, result: makeAction() },
    )
    renderWithProviders(<PendingActionDetailPageClient id={ACTION_ID} />, { dict })
    const approve = await screen.findByText(dict['ai_assistant.pendingActions.actions.approve'])

    await act(async () => {
      fireEvent.click(approve)
    })

    await waitFor(() =>
      expect(flashMock).toHaveBeenCalledWith(dict['ai_assistant.pendingActions.errors.stale_version'], 'error'),
    )
  })

  it('keeps the error flash when confirmation returns an execution failure', async () => {
    respondWith((url) =>
      url.endsWith('/confirm')
        ? { ok: true, status: 200, result: { ok: false, mutationResult: { error: { code: 'handler_error' } } } }
        : { ok: true, status: 200, result: makeAction() },
    )
    renderWithProviders(<PendingActionDetailPageClient id={ACTION_ID} />, { dict })

    await act(async () => {
      fireEvent.click(await screen.findByText(dict['ai_assistant.pendingActions.actions.approve']))
    })

    await waitFor(() =>
      expect(flashMock).toHaveBeenCalledWith(dict['ai_assistant.pendingActions.errors.execution_failed'], 'error'),
    )
    expect(flashMock).not.toHaveBeenCalledWith(dict['ai_assistant.pendingActions.flash.approved'], 'success')
  })

  it('rejects with a reason via Cmd/Ctrl+Enter in the reject dialog', async () => {
    let action = makeAction()
    respondWith((url) => {
      if (url.endsWith('/cancel')) {
        action = makeAction({
          status: 'cancelled',
          executionResult: { error: { code: 'cancelled_by_user', message: 'Wrong product' } },
        })
        return { ok: true, status: 200, result: { ok: true, pendingAction: action } }
      }
      return { ok: true, status: 200, result: action }
    })
    renderWithProviders(<PendingActionDetailPageClient id={ACTION_ID} />, { dict })

    fireEvent.click(await screen.findByText(dict['ai_assistant.pendingActions.actions.reject']))
    const textarea = await screen.findByLabelText(dict['ai_assistant.pendingActions.rejectDialog.reasonLabel'])
    fireEvent.change(textarea, { target: { value: 'Wrong product' } })

    await act(async () => {
      fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true })
    })

    await waitFor(() => expect(postedCalls()).toHaveLength(1))
    const [url, init] = postedCalls()[0] as [string, RequestInit]
    expect(url).toBe(`${DETAIL_URL}/cancel`)
    expect(JSON.parse(String(init.body))).toEqual({ reason: 'Wrong product' })
    expect(runMutationMock).toHaveBeenCalledTimes(1)
    await waitFor(() =>
      expect(flashMock).toHaveBeenCalledWith(dict['ai_assistant.pendingActions.flash.rejected'], 'success'),
    )
    const reason = await screen.findByText('Wrong product')
    expect(reason.closest('[data-pending-action-rejection-reason]')).not.toBeNull()
    expect(reason.closest('[data-pending-action-rejection-reason]')?.getAttribute('data-status')).toBe('information')
    expect(screen.getByText(dict['ai_assistant.pendingActions.status.cancelled'], { selector: 'h5' })).toBeTruthy()
    expect(screen.queryByText(dict['ai_assistant.pendingActions.detail.executionFailed'])).toBeNull()
    expect(document.querySelector('[data-pending-action-execution-error]')).toBeNull()
    expect(document.querySelector('[data-pending-action-execution-result]')).toBeNull()
    expect(screen.queryByText(dict['ai_assistant.pendingActions.actions.approve'])).toBeNull()
    expect(screen.queryByText(dict['ai_assistant.pendingActions.actions.reject'])).toBeNull()
    expect(refreshBadgeMock).toHaveBeenCalled()
  })

  it.each(['', '   '])('rejects without a reason and shows no empty alert (reason: %p)', async (reason) => {
    let action = makeAction()
    respondWith((url) => {
      if (url.endsWith('/cancel')) {
        action = makeAction({
          status: 'cancelled',
          executionResult: { error: { code: 'cancelled_by_user', message: '' } },
        })
        return { ok: true, status: 200, result: { ok: true, pendingAction: action } }
      }
      return { ok: true, status: 200, result: action }
    })
    renderWithProviders(<PendingActionDetailPageClient id={ACTION_ID} />, { dict })

    fireEvent.click(await screen.findByText(dict['ai_assistant.pendingActions.actions.reject']))
    fireEvent.change(await screen.findByLabelText(dict['ai_assistant.pendingActions.rejectDialog.reasonLabel']), {
      target: { value: reason },
    })
    await act(async () => {
      fireEvent.click(screen.getByText(dict['ai_assistant.pendingActions.rejectDialog.submit']))
    })

    expect(await screen.findByText(dict['ai_assistant.pendingActions.status.cancelled'])).toBeTruthy()
    expect(postedCalls().map(([url, init]) => [url, JSON.parse(String((init as RequestInit).body))])).toEqual([
      [`${DETAIL_URL}/cancel`, {}],
    ])
    expect(document.querySelector('[data-pending-action-execution-error]')).toBeNull()
    expect(document.querySelector('[data-pending-action-rejection-reason]')).toBeNull()
    expect(screen.queryByText(dict['ai_assistant.pendingActions.detail.executionFailed'])).toBeNull()
    expect(flashMock).toHaveBeenCalledWith(dict['ai_assistant.pendingActions.flash.rejected'], 'success')
  })

  it.each([
    null,
    {},
    { recordId: 'prod-1' },
    { error: { code: 'cancelled_by_user', message: '   ' } },
  ])('renders a stored rejection without an empty reason alert (%p)', async (executionResult) => {
    respondWith(() => ({ ok: true, status: 200, result: makeAction({ status: 'cancelled', executionResult }) }))
    renderWithProviders(<PendingActionDetailPageClient id={ACTION_ID} />, { dict })

    expect(await screen.findByText(dict['ai_assistant.pendingActions.status.cancelled'])).toBeTruthy()
    expect(document.querySelector('[data-pending-action-execution-error]')).toBeNull()
    expect(document.querySelector('[data-pending-action-rejection-reason]')).toBeNull()
    expect(document.querySelector('[data-pending-action-execution-result]')).toBeNull()
    expect(screen.queryByText(dict['ai_assistant.pendingActions.actions.approve'])).toBeNull()
    expect(screen.queryByText(dict['ai_assistant.pendingActions.actions.reject'])).toBeNull()
    expect(postedCalls()).toHaveLength(0)
  })

  it.each([
    { locale: 'en', translations: en },
    { locale: 'pl', translations: pl },
  ])('shows a stored rejection reason with a translated title ($locale)', async ({ locale, translations }) => {
    respondWith(() => ({
      ok: true,
      status: 200,
      result: makeAction({
        status: 'cancelled',
        executionResult: { error: { code: 'cancelled_by_user', message: '  Wrong product  ' } },
      }),
    }))
    renderWithProviders(<PendingActionDetailPageClient id={ACTION_ID} />, { locale, dict: translations })

    const reason = await screen.findByText('Wrong product')
    const alert = reason.closest('[data-pending-action-rejection-reason]')
    expect(alert?.getAttribute('data-status')).toBe('information')
    expect(alert?.textContent).toContain(translations['ai_assistant.pendingActions.status.cancelled'])
    expect(screen.queryByText('cancelled_by_user')).toBeNull()
    expect(document.querySelector('[data-pending-action-execution-error]')).toBeNull()
    expect(postedCalls()).toHaveLength(0)
  })

  it('closes the reject dialog on Escape without calling the API', async () => {
    respondWith(() => ({ ok: true, status: 200, result: makeAction() }))
    renderWithProviders(<PendingActionDetailPageClient id={ACTION_ID} />, { dict })

    fireEvent.click(await screen.findByText(dict['ai_assistant.pendingActions.actions.reject']))
    const textarea = await screen.findByLabelText(dict['ai_assistant.pendingActions.rejectDialog.reasonLabel'])

    await act(async () => {
      fireEvent.keyDown(textarea, { key: 'Escape' })
    })

    await waitFor(() =>
      expect(screen.queryByLabelText(dict['ai_assistant.pendingActions.rejectDialog.reasonLabel'])).toBeNull(),
    )
    expect(postedCalls()).toHaveLength(0)
    expect(runMutationMock).not.toHaveBeenCalled()
  })

  it('hides the decision buttons and shows the execution error for a failed action', async () => {
    respondWith(() => ({
      ok: true,
      status: 200,
      result: makeAction({
        status: 'failed',
        resolvedAt: '2026-10-22T10:05:00.000Z',
        executionResult: { error: { code: 'handler_error', message: 'Product is archived' } },
      }),
    }))
    renderWithProviders(<PendingActionDetailPageClient id={ACTION_ID} />, { dict })

    expect(await screen.findByText('Product is archived')).toBeTruthy()
    expect(screen.getByText(dict['ai_assistant.pendingActions.detail.executionFailed'])).toBeTruthy()
    expect(document.querySelector('[data-pending-action-execution-error]')).not.toBeNull()
    expect(document.querySelector('[data-pending-action-rejection-reason]')).toBeNull()
    expect(screen.queryByText(dict['ai_assistant.pendingActions.actions.approve'])).toBeNull()
    expect(screen.queryByText(dict['ai_assistant.pendingActions.actions.reject'])).toBeNull()
  })

  it.each(['handler_error', 'cancelled_by_user'])(
    'preserves execution failure feedback for a non-cancelled action (code: %s)',
    async (code) => {
      respondWith(() => ({
        ok: true,
        status: 200,
        result: makeAction({
          status: 'confirmed',
          executionResult: { recordId: 'prod-1', error: { code, message: 'Product is archived' } },
        }),
      }))
      renderWithProviders(<PendingActionDetailPageClient id={ACTION_ID} />, { dict })

      expect(await screen.findByText('Product is archived')).toBeTruthy()
      expect(screen.getByText(dict['ai_assistant.pendingActions.detail.executionFailed'])).toBeTruthy()
      expect(document.querySelector('[data-pending-action-execution-result]')).toBeNull()
      expect(document.querySelector('[data-pending-action-rejection-reason]')).toBeNull()
    },
  )

  it('preserves the success result for an applied action', async () => {
    respondWith(() => ({
      ok: true,
      status: 200,
      result: makeAction({ status: 'confirmed', executionResult: { recordId: 'prod-1' } }),
    }))
    renderWithProviders(<PendingActionDetailPageClient id={ACTION_ID} />, { dict })

    expect(await screen.findByText(dict['ai_assistant.pendingActions.detail.executed'])).toBeTruthy()
    expect(document.querySelector('[data-pending-action-execution-error]')).toBeNull()
    expect(document.querySelector('[data-pending-action-rejection-reason]')).toBeNull()
    expect(screen.queryByText(dict['ai_assistant.pendingActions.actions.approve'])).toBeNull()
    expect(screen.queryByText(dict['ai_assistant.pendingActions.actions.reject'])).toBeNull()
  })

  it('shows stale executing alert with audit ids and submits audit-verified reconciliation', async () => {
    let action = makeAction({
      status: 'executing',
      resolvedAt: '2026-10-22T10:01:00.000Z',
      reconciliation: {
        eligible: true,
        stale: true,
        executionActive: false,
        startedAt: '2026-10-22T10:01:00.000Z',
        staleAfterSeconds: 1800,
        ageSeconds: 2400,
        retryAfterSeconds: 0,
        correlationId: 'corr-audit-99',
        canReconcile: true,
      },
    })
    respondWith((url) => {
      if (url.endsWith('/reconcile')) {
        action = makeAction({
          status: 'failed',
          resolvedAt: '2026-10-22T10:01:00.000Z',
          executionResult: {
            error: { code: 'reconciled_not_applied', message: 'No audit entry found' },
            reconciliation: {
              outcome: 'not_applied',
              auditVerified: true,
              reconciledByUserId: 'approver-1',
              reconciledAt: '2026-10-22T10:41:00.000Z',
              reason: 'No audit entry found',
            },
          },
        })
        return { ok: true, status: 200, result: { ok: true, pendingAction: action } }
      }
      return { ok: true, status: 200, result: action }
    })
    renderWithProviders(<PendingActionDetailPageClient id={ACTION_ID} />, { dict })

    expect(await screen.findByText(dict['ai_assistant.pendingActions.detail.executingStaleTitle'])).toBeTruthy()
    expect(screen.getByText(/corr-audit-99/)).toBeTruthy()
    fireEvent.click(screen.getByText(dict['ai_assistant.pendingActions.actions.reconcile']))

    const submit = await screen.findByText(dict['ai_assistant.pendingActions.reconcileDialog.submit'])
    expect((submit as HTMLButtonElement).disabled).toBe(true)

    fireEvent.change(screen.getByLabelText(dict['ai_assistant.pendingActions.reconcileDialog.reasonLabel']), {
      target: { value: 'No audit entry found' },
    })
    fireEvent.click(screen.getByLabelText(dict['ai_assistant.pendingActions.reconcileDialog.auditVerifiedLabel']))
    expect((submit as HTMLButtonElement).disabled).toBe(false)

    await act(async () => {
      fireEvent.click(submit)
    })

    await waitFor(() => expect(postedCalls()).toHaveLength(1))
    const [url, init] = postedCalls()[0] as [string, RequestInit]
    expect(url).toBe(`${DETAIL_URL}/reconcile`)
    expect(JSON.parse(String(init.body))).toEqual({
      outcome: 'not_applied',
      auditVerified: true,
      reason: 'No audit entry found',
    })
    expect(flashMock).toHaveBeenCalledWith(dict['ai_assistant.pendingActions.flash.reconciled'], 'success')
    expect(await screen.findByText(dict['ai_assistant.pendingActions.detail.reconciledNotApplied'])).toBeTruthy()
    expect(screen.getByText('No audit entry found')).toBeTruthy()
  })

  it('hides reconcile button while executing row is still within the safety window', async () => {
    respondWith(() => ({
      ok: true,
      status: 200,
      result: makeAction({
        status: 'executing',
        reconciliation: {
          eligible: false,
          stale: false,
          executionActive: false,
          startedAt: '2026-10-22T10:01:00.000Z',
          staleAfterSeconds: 1800,
          ageSeconds: 120,
          retryAfterSeconds: 1680,
          correlationId: null,
          canReconcile: true,
        },
      }),
    }))
    renderWithProviders(<PendingActionDetailPageClient id={ACTION_ID} />, { dict })

    expect(await screen.findByText(dict['ai_assistant.pendingActions.detail.executingTitle'])).toBeTruthy()
    expect(screen.queryByText(dict['ai_assistant.pendingActions.actions.reconcile'])).toBeNull()
    expect(screen.getByText(/1680s/)).toBeTruthy()
  })

  it('ticks down the executing countdown and automatically refreshes at eligibility time without navigation', async () => {
    jest.useFakeTimers()
    try {
      let fetchCount = 0
      let becomeEligible = false
      respondWith(() => {
        fetchCount += 1
        return {
          ok: true,
          status: 200,
          result: makeAction({
            status: 'executing',
            reconciliation: becomeEligible
              ? {
                  eligible: true,
                  stale: true,
                  executionActive: false,
                  startedAt: '2026-10-22T10:01:00.000Z',
                  staleAfterSeconds: 1800,
                  ageSeconds: 1800,
                  retryAfterSeconds: 0,
                  correlationId: 'corr-auto-1',
                  canReconcile: true,
                }
              : {
                  eligible: false,
                  stale: false,
                  executionActive: false,
                  startedAt: '2026-10-22T10:01:00.000Z',
                  staleAfterSeconds: 1800,
                  ageSeconds: 1798,
                  retryAfterSeconds: 2,
                  correlationId: 'corr-auto-1',
                  canReconcile: true,
                },
          }),
        }
      })

      renderWithProviders(<PendingActionDetailPageClient id={ACTION_ID} />, { dict })

      expect(await screen.findByText(dict['ai_assistant.pendingActions.detail.executingTitle'])).toBeTruthy()
      expect(screen.queryByText(dict['ai_assistant.pendingActions.actions.reconcile'])).toBeNull()
      expect(screen.getByText(/2s/)).toBeTruthy()

      await act(async () => {
        jest.advanceTimersByTime(1_000)
      })
      expect(screen.getByText(/1s/)).toBeTruthy()

      becomeEligible = true
      await act(async () => {
        jest.advanceTimersByTime(1_000)
      })

      expect(await screen.findByText(dict['ai_assistant.pendingActions.detail.executingStaleTitle'])).toBeTruthy()
      expect(screen.getByText(dict['ai_assistant.pendingActions.actions.reconcile'])).toBeTruthy()
      const settledFetchCount = fetchCount

      await act(async () => {
        jest.advanceTimersByTime(15_000)
      })
      expect(fetchCount).toBe(settledFetchCount)
    } finally {
      jest.useRealTimers()
    }
  })

  it('keeps the reconcile button hidden and explains when a stale action is still actively running', async () => {
    respondWith(() => ({
      ok: true,
      status: 200,
      result: makeAction({
        status: 'executing',
        reconciliation: {
          eligible: false,
          stale: true,
          executionActive: true,
          startedAt: '2026-10-22T10:01:00.000Z',
          staleAfterSeconds: 1800,
          ageSeconds: 2400,
          retryAfterSeconds: 0,
          correlationId: 'corr-live-1',
          canReconcile: true,
        },
      }),
    }))
    renderWithProviders(<PendingActionDetailPageClient id={ACTION_ID} />, { dict })

    expect(
      await screen.findByText(dict['ai_assistant.pendingActions.detail.executingStillActiveDescription']),
    ).toBeTruthy()
    expect(screen.queryByText(dict['ai_assistant.pendingActions.actions.reconcile'])).toBeNull()
  })

  it('submits reconciliation via Cmd/Ctrl+Enter only after audit verification is checked', async () => {
    let action = makeAction({
      status: 'executing',
      resolvedAt: '2026-10-22T10:01:00.000Z',
      reconciliation: {
        eligible: true,
        stale: true,
        executionActive: false,
        startedAt: '2026-10-22T10:01:00.000Z',
        staleAfterSeconds: 1800,
        ageSeconds: 2400,
        retryAfterSeconds: 0,
        correlationId: 'corr-kb-1',
        canReconcile: true,
      },
    })
    respondWith((url) => {
      if (url.endsWith('/reconcile')) {
        action = makeAction({
          status: 'confirmed',
          executionResult: {
            recordId: 'prod-42',
            reconciliation: {
              outcome: 'applied',
              auditVerified: true,
              reconciledByUserId: 'approver-1',
              reconciledAt: '2026-10-22T10:41:00.000Z',
            },
          },
        })
        return { ok: true, status: 200, result: { ok: true, pendingAction: action } }
      }
      return { ok: true, status: 200, result: action }
    })
    renderWithProviders(<PendingActionDetailPageClient id={ACTION_ID} />, { dict })

    fireEvent.click(await screen.findByText(dict['ai_assistant.pendingActions.actions.reconcile']))
    fireEvent.click(await screen.findByText(dict['ai_assistant.pendingActions.reconcileDialog.outcomeApplied']))
    const recordIdInput = screen.getByLabelText(dict['ai_assistant.pendingActions.reconcileDialog.recordIdLabel'])
    fireEvent.change(recordIdInput, { target: { value: 'prod-42' } })

    await act(async () => {
      fireEvent.keyDown(recordIdInput, { key: 'Enter', ctrlKey: true })
    })
    expect(postedCalls()).toHaveLength(0)

    fireEvent.click(screen.getByLabelText(dict['ai_assistant.pendingActions.reconcileDialog.auditVerifiedLabel']))
    await act(async () => {
      fireEvent.keyDown(recordIdInput, { key: 'Enter', metaKey: true })
    })

    await waitFor(() => expect(postedCalls()).toHaveLength(1))
    const [url, init] = postedCalls()[0] as [string, RequestInit]
    expect(url).toBe(`${DETAIL_URL}/reconcile`)
    expect(JSON.parse(String(init.body))).toEqual({
      outcome: 'applied',
      auditVerified: true,
      recordId: 'prod-42',
    })
    expect(await screen.findByText(dict['ai_assistant.pendingActions.detail.reconciledApplied'])).toBeTruthy()
  })

  it('renders the not-found state on 404', async () => {
    respondWith(() => ({ ok: false, status: 404, result: { error: 'nope', code: 'pending_action_not_found' } }))
    renderWithProviders(<PendingActionDetailPageClient id={ACTION_ID} />, { dict })
    expect(await screen.findByText(dict['ai_assistant.pendingActions.detail.notFound'])).toBeTruthy()
  })
})
