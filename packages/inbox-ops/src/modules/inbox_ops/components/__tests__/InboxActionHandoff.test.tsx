/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { InboxActionHandoff, type InboxFormDraft } from '@open-mercato/core/helpers/inbox/InboxActionHandoff'
import { ReplyReview } from '../proposals/ReplyReview'
import type { ActionDetail } from '../proposals/types'

const mockApi = jest.fn()
const mockPush = jest.fn()
let mockParams: URLSearchParams
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
  useSearchParams: () => mockParams,
}))
// The host's legacy order-only message overrides module dictionaries and omits the receipt.
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback: string) => key === 'inbox_ops.flash.complete_failed'
    ? 'Order created but failed to update inbox action status.'
    : fallback,
}))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({ useOrganizationScopeVersion: () => 1 }))
jest.mock('@open-mercato/ui/backend/modules/useModuleEnabled', () => ({ useModuleEnabled: () => true }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: (...args: unknown[]) => mockApi(...args) }))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: ({ operation }: { operation: () => unknown }) => operation() }),
}))
jest.mock('@open-mercato/ui/backend/Page', () => ({ Page: React.Fragment, PageBody: React.Fragment }))
jest.mock('@open-mercato/ui/backend/detail', () => ({
  ErrorMessage: ({ label }: { label: string }) => <p>{label}</p>,
  LoadingMessage: () => null,
  RecordNotFoundState: ({ label }: { label: string }) => <p>{label}</p>,
}))

const action = {
  id: 'one', proposalId: 'p', organizationId: 'org', tenantId: 'tenant', actionType: 'create_quote',
  status: 'pending', updatedAt: '2026-01-15T12:00:00.000Z', payload: { notes: 'First' },
}
const response = (...actions: typeof action[]) => ({ ok: true, result: { actions } })
let draft: InboxFormDraft
function renderForm(value: InboxFormDraft | null) {
  if (!value) return <p>Unlinked</p>
  draft = value
  return <p>{String(value.payload.notes)}</p>
}

beforeEach(() => {
  sessionStorage.clear()
  mockApi.mockReset()
  mockPush.mockClear()
  mockParams = new URLSearchParams({ fromInboxProposal: 'p', fromInboxAction: 'one' })
})

it('loads the URL action on navigation and stops a save after a competing review', async () => {
  const second = { ...action, id: 'two', payload: { notes: 'Second' } }
  mockApi.mockResolvedValue(response(action, second))
  const view = render(<InboxActionHandoff kind="quote">{renderForm}</InboxActionHandoff>)
  await screen.findByText('First')
  mockParams.set('fromInboxAction', 'two')
  view.rerender(<InboxActionHandoff kind="quote">{renderForm}</InboxActionHandoff>)
  await screen.findByText('Second')
  mockApi.mockResolvedValueOnce({ ok: true, result: { ok: true, resumed: false } })
  await draft.beforeCreate()
  expect(mockApi.mock.calls[2][0]).toBe('/api/inbox_ops/proposals/p/actions/two/complete')
  expect(JSON.parse(mockApi.mock.calls[2][1].body)).toMatchObject({
    operation: 'reserve', expectedUpdatedAt: second.updatedAt, reservationId: expect.any(String),
  })
  mockApi.mockResolvedValueOnce({ ok: false, status: 409 })
  await expect(draft.beforeCreate()).rejects.toThrow('This action has changed')
})

it('never creates an unrelated record if the source is missing or of another kind', async () => {
  mockApi.mockResolvedValue(response(action))
  render(<InboxActionHandoff kind="product">{renderForm}</InboxActionHandoff>)
  await screen.findByText('Proposal not found.')
  expect(screen.queryByText('Unlinked')).toBeNull()
})

it.each(['quote', 'product'] as const)('retries only the link for a %s after a 500 and reload', async (kind) => {
  const source = response({ ...action, actionType: `create_${kind}` })
  mockApi.mockResolvedValueOnce(source)
    .mockResolvedValueOnce({ ok: true, result: { ok: true, resumed: false } })
    .mockResolvedValueOnce({ ok: false, status: 500 })
  const view = render(<InboxActionHandoff kind={kind}>{renderForm}</InboxActionHandoff>)
  await screen.findByText('First')
  await draft.beforeCreate()
  await React.act(async () => { expect(await draft.complete('saved-id')).toBe(false) })
  await screen.findByText('Record saved-id was created, but linking it to the inbox failed.')
  view.unmount()
  const saved = { ...action, actionType: `create_${kind}`, status: 'executed', createdEntityId: 'saved-id', executionError: 'pending', updatedAt: '2026-03-01T10:00:00.000Z' }
  mockApi.mockResolvedValueOnce(response(saved)).mockResolvedValueOnce({ ok: true, result: { ok: true } })
  render(<InboxActionHandoff kind={kind}>{renderForm}</InboxActionHandoff>)
  fireEvent.click(await screen.findByText('Retry linking'))
  await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/backend/inbox-ops/proposals/p'))
  expect(mockApi.mock.calls[2]).toEqual(mockApi.mock.calls[4])
  expect(JSON.parse(mockApi.mock.calls[4][1].body)).toMatchObject({
    reservationId: JSON.parse(mockApi.mock.calls[1][1].body).reservationId,
    createdEntityId: 'saved-id', expectedUpdatedAt: action.updatedAt,
    createdEntityType: kind === 'product' ? 'catalog_product' : 'sales_quote',
  })
  expect(sessionStorage.length).toBe(0)
})

it('releases a refused write but never repeats an uncertain product creation', async () => {
  const product = { ...action, actionType: 'create_product' }
  mockApi.mockResolvedValueOnce(response(product))
    .mockResolvedValueOnce({ ok: true, result: { ok: true } })
    .mockResolvedValueOnce({ ok: true, result: { ok: true } })
    .mockResolvedValueOnce({ ok: true, result: { ok: true, resumed: true } })
  render(<InboxActionHandoff kind="product">{renderForm}</InboxActionHandoff>)
  await screen.findByText('First')
  await draft.beforeCreate()
  await draft.createFailed({ status: 422 })
  const request = (n: number) => JSON.parse(mockApi.mock.calls[n][1].body)
  expect(request(2)).toEqual({ ...request(1), operation: 'release' })
  await React.act(async () => { await expect(draft.beforeCreate()).rejects.toThrow() })
  await screen.findByText(/Check Catalog/)
  expect(screen.queryByText('First')).toBeNull()
})

it('shows final reply content, suppresses another send and flags stale delivery claims', () => {
  const reply: ActionDetail = {
    ...action, actionType: 'draft_reply', sortOrder: 1, description: 'Draft', confidence: '1', status: 'executed',
    payload: { to: 'buyer@example.test', subject: 'Details', body: 'Full reply' },
  }
  const onSend = jest.fn()
  const view = render(<ReplyReview action={reply} sending={false} onSend={onSend} />)
  expect(screen.getByText('Full reply')).toBeTruthy()
  expect(screen.getByText(/buyer@example.test/)).toBeTruthy()
  fireEvent.click(screen.getByText('Send Reply'))
  expect(onSend).toHaveBeenCalledWith(reply.id)
  view.rerender(<ReplyReview action={{ ...reply, metadata: { replySentAt: action.updatedAt } }} sending={false} onSend={onSend} />)
  expect(screen.queryByRole('button')).toBeNull()
  view.rerender(<ReplyReview action={{ ...reply, metadata: { replySendClaimedAt: '2020-01-01' } }} sending={false} onSend={onSend} />)
  expect(screen.getByText(/Delivery is uncertain/)).toBeTruthy()
  expect(screen.queryByRole('button')).toBeNull()
})
