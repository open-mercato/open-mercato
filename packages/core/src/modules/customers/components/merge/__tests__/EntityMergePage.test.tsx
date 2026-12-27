/** @jest-environment jsdom */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { EntityMergePage } from '../EntityMergePage'

const mockRead = jest.fn()
const mockWrite = jest.fn()
const mockPush = jest.fn()
const mockGuard = jest.fn(({ operation }: { operation: () => Promise<unknown> }) => operation())
const mockRetry = jest.fn()
const mockTranslate = (key: string) => key
const mockRequest = { survivorId: '11111111-1111-4111-8111-111111111111' }
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => mockTranslate }))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({ useOrganizationScopeVersion: () => 0 }))
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: mockPush }), useSearchParams: () => ({ get: (key: string) => key === 'left' ? '11111111-1111-4111-8111-111111111111' : '22222222-2222-4222-8222-222222222222' }) }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ withScopedApiRequestHeaders: (_headers: unknown, operation: () => Promise<unknown>) => operation(), readApiResultOrThrow: (...args: unknown[]) => mockRead(...args), apiCallOrThrow: (...args: unknown[]) => mockWrite(...args) }))
jest.mock('@open-mercato/ui/backend/utils/customFieldForms', () => ({ fetchCustomFieldFormStructure: async () => ({ fields: [] }) }))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({ useGuardedMutation: () => ({ runMutation: mockGuard, retryLastMutation: mockRetry }) }))
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({ useConfirmDialog: () => ({ confirm: async () => true, ConfirmDialogElement: null }) }))
const mockSurface = jest.fn((..._args: unknown[]) => false)
jest.mock('@open-mercato/ui/backend/conflicts', () => ({ surfaceRecordConflict: (...args: unknown[]) => mockSurface(...args) }))
jest.mock('@open-mercato/ui/backend/Page', () => ({ Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>, PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }))
jest.mock('@open-mercato/ui/backend/detail', () => ({ LoadingMessage: () => <p>Loading</p>, ErrorMessage: ({ label }: { label: string }) => <p>{label}</p> }))
let mockFormMounts = 0
let mockFormUnmounts = 0
function MockEntityMergeForm({ preview, onSubmit, onSurvivorSideChange, survivorSide, submitError, refreshing }: {
  preview: { revision: number; survivorId?: string; preflight?: { blockers: Array<{ label: string }> } }
  onSubmit: (request: unknown) => void
  onSurvivorSideChange?: (side: 'left' | 'right') => void
  survivorSide?: string
  submitError: string | null
  refreshing: boolean
}) {
  React.useEffect(() => { mockFormMounts += 1; return () => { mockFormUnmounts += 1 } }, [])
  return <>
    <p>Revision {preview.revision}</p>
    <p data-testid="preview-survivor">{preview.survivorId ?? 'none'}</p>
    <p data-testid="survivor-side">{survivorSide}</p>
    <p data-testid="refreshing">{String(refreshing)}</p>
    <p data-testid="submit-error">{submitError}</p>
    {preview.preflight?.blockers.map(({ label }) => <p role="alert" key={label}>{label}</p>)}
    <button onClick={() => onSubmit(mockRequest)}>Submit</button>
    <button onClick={() => onSurvivorSideChange?.('right')}>Keep right</button>
    <button onClick={() => onSurvivorSideChange?.('left')}>Keep left</button>
  </>
}
jest.mock('../EntityMergeForm', () => ({ EntityMergeForm: (props: Record<string, unknown>) => MockEntityMergeForm(props as Parameters<typeof MockEntityMergeForm>[0]) }))
beforeEach(() => { jest.clearAllMocks(); mockFormMounts = 0; mockFormUnmounts = 0; mockSurface.mockReturnValue(false); mockRead.mockResolvedValue({ revision: 1 }) })
test('price conflict reloads comparison and reports mandatory acceptance without navigation', async () => {
  mockWrite.mockRejectedValue({ status: 409, code: 'merge_prices_changed' })
  mockRead.mockResolvedValueOnce({ revision: 1 }).mockResolvedValueOnce({ revision: 2 })
  render(<EntityMergePage kind="people" />)
  fireEvent.click(await screen.findByText('Submit'))
  await screen.findByText('Revision 2')
  expect(screen.getByText('customers.merge.conflict')).toBeTruthy()
  expect(mockPush).not.toHaveBeenCalled()
  expect(mockGuard.mock.calls[0][0]).toEqual(expect.objectContaining({ context: expect.objectContaining({ retryLastMutation: mockRetry }) }))
})
test('successful company merge opens the retained company on the companies-v2 detail page', async () => {
  mockWrite.mockResolvedValue({ result: { survivorId: mockRequest.survivorId } })
  render(<EntityMergePage kind="companies" />)
  fireEvent.click(await screen.findByText('Submit'))
  await waitFor(() => expect(mockPush).toHaveBeenCalledWith(`/backend/customers/companies-v2/${mockRequest.survivorId}`))
})
test('successful person merge opens the retained person on the people-v2 detail page', async () => {
  mockWrite.mockResolvedValue({ result: { survivorId: mockRequest.survivorId } })
  render(<EntityMergePage kind="people" />)
  fireEvent.click(await screen.findByText('Submit'))
  await waitFor(() => expect(mockPush).toHaveBeenCalledWith(`/backend/customers/people-v2/${mockRequest.survivorId}`))
})
const LEFT = '11111111-1111-4111-8111-111111111111'
const RIGHT = '22222222-2222-4222-8222-222222222222'
const previewUrl = (call: unknown[]) => new URL(String(call[0]), 'http://localhost')
test('initial preview is requested with the left record as survivor', async () => {
  render(<EntityMergePage kind="people" />)
  await screen.findByText('Revision 1')
  const url = previewUrl(mockRead.mock.calls[0])
  expect(url.pathname).toBe('/api/customers/people/merge')
  expect(Object.fromEntries(url.searchParams)).toEqual({ left: LEFT, right: RIGHT, survivorId: LEFT })
})
test('switching the survivor refetches the directional preflight with survivorId and keeps the form mounted', async () => {
  mockRead.mockResolvedValueOnce({ revision: 1, survivorId: LEFT }).mockResolvedValueOnce({ revision: 2, survivorId: RIGHT })
  render(<EntityMergePage kind="people" />)
  await screen.findByText('Revision 1')
  expect(mockFormMounts).toBe(1)
  fireEvent.click(screen.getByText('Keep right'))
  await screen.findByText('Revision 2')
  const url = previewUrl(mockRead.mock.calls[1])
  expect(Object.fromEntries(url.searchParams)).toEqual({ left: LEFT, right: RIGHT, survivorId: RIGHT })
  expect(screen.getByTestId('preview-survivor').textContent).toBe(RIGHT)
  expect(screen.getByTestId('survivor-side').textContent).toBe('right')
  expect(mockFormUnmounts).toBe(0)
  expect(mockFormMounts).toBe(1)
  expect(screen.queryByText('Loading')).toBeNull()
})
test('switching back to the left record requests survivorId=left and refresh keeps the chosen direction', async () => {
  render(<EntityMergePage kind="people" />)
  await screen.findByText('Revision 1')
  fireEvent.click(screen.getByText('Keep right'))
  await waitFor(() => expect(mockRead).toHaveBeenCalledTimes(2))
  fireEvent.click(screen.getByText('Keep left'))
  await waitFor(() => expect(mockRead).toHaveBeenCalledTimes(3))
  expect(previewUrl(mockRead.mock.calls[2]).searchParams.get('survivorId')).toBe(LEFT)
  fireEvent.click(screen.getByText('Keep right'))
  await waitFor(() => expect(mockRead).toHaveBeenCalledTimes(4))
  mockWrite.mockRejectedValue({ status: 409, code: 'merge_prices_changed' })
  fireEvent.click(screen.getByText('Submit'))
  await waitFor(() => expect(mockRead).toHaveBeenCalledTimes(5))
  expect(previewUrl(mockRead.mock.calls[4]).searchParams.get('survivorId')).toBe(RIGHT)
})
test('optimistic-lock 409 is delegated to surfaceRecordConflict and does not show a second merge conflict error', async () => {
  const failure = { status: 409, code: 'optimistic_lock_conflict', body: { code: 'optimistic_lock_conflict' } }
  mockWrite.mockRejectedValue(failure)
  mockSurface.mockReturnValue(true)
  render(<EntityMergePage kind="people" />)
  fireEvent.click(await screen.findByText('Submit'))
  await waitFor(() => expect(mockSurface).toHaveBeenCalledTimes(1))
  expect(mockSurface).toHaveBeenCalledWith(failure, mockTranslate, { onRefresh: expect.any(Function) })
  expect(screen.queryByText('customers.merge.conflict')).toBeNull()
  expect(screen.getByTestId('submit-error').textContent).toBe('')
  expect(mockRead).toHaveBeenCalledTimes(1)
  expect(mockPush).not.toHaveBeenCalled()
  // the banner's Refresh action reloads the comparison
  const { onRefresh } = mockSurface.mock.calls[0][2] as { onRefresh: () => void }
  mockRead.mockResolvedValueOnce({ revision: 3 })
  act(() => onRefresh())
  await screen.findByText('Revision 3')
  expect(mockRead).toHaveBeenCalledTimes(2)
})
test('record-lock style 409 handled by surfaceRecordConflict never reaches the generic price-conflict path', async () => {
  mockWrite.mockRejectedValue({ status: 409, code: 'record_locked' })
  mockSurface.mockReturnValue(true)
  render(<EntityMergePage kind="companies" />)
  fireEvent.click(await screen.findByText('Submit'))
  await waitFor(() => expect(mockSurface).toHaveBeenCalled())
  expect(screen.queryByText('customers.merge.conflict')).toBeNull()
  expect(mockRead).toHaveBeenCalledTimes(1)
})
test('409 merge_blocked reloads the preview and shows the translated blocker reason, not the price conflict', async () => {
  mockWrite.mockRejectedValue({ status: 409, body: { code: 'merge_blocked', blockers: [
    { participantId: 'customers', code: 'hierarchy_cycle', label: 'customers.merge.errors.hierarchy_cycle' },
    { participantId: 'customers', code: 'hierarchy_cycle', label: 'customers.merge.errors.hierarchy_cycle' },
    { participantId: 'x', code: 'permission', label: 'customers.merge.errors.permission' },
  ] } })
  mockRead.mockResolvedValueOnce({ revision: 1 }).mockResolvedValueOnce({ revision: 2, preflight: { blockers: [{ label: 'customers.merge.errors.hierarchy_cycle' }] } })
  render(<EntityMergePage kind="companies" />)
  fireEvent.click(await screen.findByText('Submit'))
  await screen.findByText('Revision 2')
  await waitFor(() => expect(screen.getByTestId('submit-error').textContent).toBe('customers.merge.errors.permission'))
  expect(screen.getAllByText('customers.merge.errors.hierarchy_cycle')).toHaveLength(1)
  expect(screen.queryByText('customers.merge.conflict')).toBeNull()
  expect(mockRead).toHaveBeenCalledTimes(2)
  expect(mockPush).not.toHaveBeenCalled()
})
test('409 merge_blocked without blocker labels falls back to the generic blocked message', async () => {
  mockWrite.mockRejectedValue({ status: 409, body: { code: 'merge_blocked', blockers: [] } })
  mockRead.mockResolvedValueOnce({ revision: 1 }).mockResolvedValueOnce({ revision: 2, preflight: { blockers: [] } })
  render(<EntityMergePage kind="people" />)
  fireEvent.click(await screen.findByText('Submit'))
  await screen.findByText('Revision 2')
  await waitFor(() => expect(screen.getByTestId('submit-error').textContent).not.toBe(''))
  expect(screen.queryByText('customers.merge.conflict')).toBeNull()
})
test('409 merge_prices_changed reloads the preview and shows customers.merge.conflict with the directional survivor', async () => {
  mockWrite.mockRejectedValue({ status: 409, body: { code: 'merge_prices_changed' } })
  render(<EntityMergePage kind="people" />)
  await screen.findByText('Revision 1')
  fireEvent.click(screen.getByText('Keep right'))
  await waitFor(() => expect(mockRead).toHaveBeenCalledTimes(2))
  mockRead.mockResolvedValueOnce({ revision: 9, survivorId: RIGHT })
  fireEvent.click(screen.getByText('Submit'))
  await screen.findByText('Revision 9')
  expect(screen.getByTestId('submit-error').textContent).toBe('customers.merge.conflict')
  expect(mockSurface).toHaveBeenCalledTimes(1)
  expect(previewUrl(mockRead.mock.calls[2]).searchParams.get('survivorId')).toBe(RIGHT)
})
