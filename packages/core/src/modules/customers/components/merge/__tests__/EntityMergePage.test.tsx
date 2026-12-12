/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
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
jest.mock('@open-mercato/ui/backend/conflicts', () => ({ surfaceRecordConflict: () => false }))
jest.mock('@open-mercato/ui/backend/Page', () => ({ Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>, PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }))
jest.mock('@open-mercato/ui/backend/detail', () => ({ LoadingMessage: () => <p>Loading</p>, ErrorMessage: ({ label }: { label: string }) => <p>{label}</p> }))
jest.mock('../EntityMergeForm', () => ({ EntityMergeForm: ({ preview, onSubmit, submitError }: { preview: { revision: number }; onSubmit: (request: unknown) => void; submitError: string }) => <><p>Revision {preview.revision}</p><p>{submitError}</p><button onClick={() => onSubmit(mockRequest)}>Submit</button></> }))
beforeEach(() => { jest.clearAllMocks(); mockRead.mockResolvedValue({ revision: 1 }) })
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
test('successful company merge opens the retained company', async () => {
  mockWrite.mockResolvedValue({ result: { survivorId: mockRequest.survivorId } })
  render(<EntityMergePage kind="companies" />)
  fireEvent.click(await screen.findByText('Submit'))
  await waitFor(() => expect(mockPush).toHaveBeenCalledWith(`/backend/customers/companies/${mockRequest.survivorId}`))
})
