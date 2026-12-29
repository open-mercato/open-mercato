/** @jest-environment jsdom */
import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { dismissRecordConflict, getRecordConflictForTest } from '@open-mercato/ui/backend/conflicts'
import dictionary from '../../../../i18n/en.json'
import plDictionary from '../../../../i18n/pl.json'
import ReconciliationsPage from '../page'

const mockApi = jest.fn()
const mockCreate = jest.fn()
const mockFlash = jest.fn()
const mockRouter = { push: jest.fn(), refresh: jest.fn() }
let mockScopeVersion = 0
jest.mock('next/navigation', () => ({ useRouter: () => mockRouter, usePathname: () => '/', useSearchParams: () => new URLSearchParams() }))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({ useOrganizationScopeVersion: () => mockScopeVersion }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/apiCall'), apiCall: (...args: unknown[]) => mockApi(...args),
}))
jest.mock('@open-mercato/ui/backend/utils/crud', () => ({ createCrud: (...args: unknown[]) => mockCreate(...args) }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: (...args: unknown[]) => mockFlash(...args) }))
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({ useConfirmDialog: () => ({ confirm: async () => true, ConfirmDialogElement: null }) }))
jest.mock('@open-mercato/ui/backend/utils/customFieldForms', () => ({
  buildFormFieldsFromCustomFields: () => [], buildFormFieldFromCustomFieldDef: jest.fn(),
  fetchCustomFieldFormStructure: async () => ({ fields: [], definitions: [], metadata: { items: [], fieldsetsByEntity: {}, entitySettings: {} } }),
}))
jest.mock('@open-mercato/ui/backend/Page', () => ({ Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>, PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>, PageHeader: () => null }))
jest.mock('@open-mercato/ui/backend/DataTable', () => ({ DataTable: ({ data, onRowClick }: { data: Array<{ id: string }>; onRowClick: (row: { id: string }) => void }) => <div>{data.map((row) => <button key={row.id} onClick={() => onRowClick(row)}>{row.id}</button>)}</div> }))

const row = { id: 'case-real-form', transactionId: 'transaction', paymentId: 'payment', providerKey: 'fixture', providerSessionId: 'charge-session', gatewayPaymentId: 'charge', parentDeleted: true,
  updatedAt: new Date().toISOString(), reconciliation: { status: 'required', capture: { amount: '100', currencyCode: 'USD' } } }

beforeEach(() => {
  jest.clearAllMocks()
  mockScopeVersion = 0
  dismissRecordConflict()
  mockApi.mockImplementation(async (url: string) => {
    if (url === '/api/auth/feature-check') {
      return { ok: true, result: { ok: true, granted: ['payment_gateways.refund'] } }
    }
    return { ok: true, result: { items: [row], total: 1, totalPages: 1 } }
  })
})

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

async function showForm(localeDict: Record<string, string> = dictionary) {
  const view = renderWithProviders(<ReconciliationsPage />, {
    dict: {
      ...localeDict,
      'ui.forms.errors.required': 'Required',
      'ui.forms.errors.highlighted': 'Please fix the highlighted fields.',
      'ui.forms.flash.recordModified': 'Record changed; refresh before retrying.',
    },
  })
  fireEvent.click(await screen.findByText(row.id))
  const refundRefPattern = new RegExp(escapeRegExp(localeDict['payment_gateways.reconciliation.refundReference']))
  await screen.findByLabelText(refundRefPattern)
  return view
}

async function fillEvidence(localeDict: Record<string, string> = dictionary) {
  fireEvent.change(screen.getByLabelText(new RegExp(escapeRegExp(localeDict['payment_gateways.reconciliation.refundReference']))), { target: { value: 'fixture-receipt' } })
  fireEvent.change(screen.getByLabelText(new RegExp(escapeRegExp(localeDict['payment_gateways.reconciliation.confirmedAt']))), { target: { value: new Date(Date.now() - 1000).toISOString() } })
  fireEvent.click(screen.getByRole('checkbox'))
}

it('requires the actual evidence fields and human attestation before submitting', async () => {
  const view = await showForm()
  await act(async () => { fireEvent.submit(view.container.querySelector('form') as HTMLFormElement) })
  expect(mockCreate).not.toHaveBeenCalled()
  expect(await screen.findAllByText('Required')).not.toHaveLength(0)
})

it('retains the form and evidence after a real optimistic conflict without showing success', async () => {
  const conflict = Object.assign(new Error('fixture conflict'), { status: 409, code: 'optimistic_lock_conflict', currentUpdatedAt: new Date(Date.now() + 1000).toISOString(), expectedUpdatedAt: row.updatedAt })
  mockCreate.mockRejectedValue(conflict)
  const view = await showForm()
  await fillEvidence()
  await act(async () => { fireEvent.submit(view.container.querySelector('form') as HTMLFormElement) })
  await waitFor(() => expect(getRecordConflictForTest()).not.toBeNull())
  expect((screen.getByLabelText(/Provider refund reference/) as HTMLInputElement).value).toBe('fixture-receipt')
  expect(mockFlash).not.toHaveBeenCalledWith(expect.anything(), 'success')
})

it('shows a business refusal and keeps the evidence available for correction', async () => {
  mockCreate.mockRejectedValue(new Error('fixture receipt already used'))
  const view = await showForm()
  await fillEvidence()
  await act(async () => { fireEvent.submit(view.container.querySelector('form') as HTMLFormElement) })
  expect(await screen.findByText('fixture receipt already used')).toBeTruthy()
  expect(mockFlash).not.toHaveBeenCalledWith(expect.anything(), 'success')
})

it('preserves the selected case and unsaved draft across cold-load scope refreshes', async () => {
  const view = await showForm()
  fireEvent.change(screen.getByLabelText(/Provider refund reference/), { target: { value: 'in-progress-draft' } })
  mockScopeVersion = 1
  view.rerender(<ReconciliationsPage />)
  await waitFor(() => expect(mockApi).toHaveBeenCalledWith('/api/payment_gateways/reconciliations?page=1&status=required'))
  expect((screen.getByLabelText(/Provider refund reference/) as HTMLInputElement).value).toBe('in-progress-draft')
})

it('normalizes Polish decimal-comma amounts before submitting reconciliation evidence', async () => {
  mockCreate.mockResolvedValue({ ok: true })
  const view = await showForm()
  await fillEvidence()
  fireEvent.change(screen.getByLabelText(/Exact amount/), { target: { value: '123,45' } })
  await act(async () => { fireEvent.submit(view.container.querySelector('form') as HTMLFormElement) })
  await waitFor(() => expect(mockCreate).toHaveBeenCalledWith(
    `payment_gateways/reconciliations/${row.id}/resolve`,
    expect.objectContaining({ refund: { amount: '123.45', currencyCode: 'USD' }, refundReference: 'fixture-receipt', confirmed: true }),
    expect.anything(),
  ))
})

it('accepts valid decimal-dot amounts and submits them unchanged', async () => {
  mockCreate.mockResolvedValue({ ok: true })
  const view = await showForm()
  await fillEvidence()
  fireEvent.change(screen.getByLabelText(/Exact amount/), { target: { value: '123.45' } })
  await act(async () => { fireEvent.submit(view.container.querySelector('form') as HTMLFormElement) })
  await waitFor(() => expect(mockCreate).toHaveBeenCalledWith(
    `payment_gateways/reconciliations/${row.id}/resolve`,
    expect.objectContaining({ refund: { amount: '123.45', currencyCode: 'USD' }, refundReference: 'fixture-receipt', confirmed: true }),
    expect.anything(),
  ))
})

it.each(['abc', '12,5,0'])(
  'shows a localized field validation error under Exact amount for malformed input %s without calling the API',
  async (invalidAmount) => {
    const view = await showForm()
    await fillEvidence()
    fireEvent.change(screen.getByLabelText(/Exact amount/), { target: { value: invalidAmount } })
    await act(async () => { fireEvent.submit(view.container.querySelector('form') as HTMLFormElement) })
    expect(mockCreate).not.toHaveBeenCalled()
    const amountField = screen.getByLabelText(/Exact amount/).closest('[data-crud-field-id="refundAmount"]')
    expect(await screen.findByText(dictionary['payment_gateways.errors.amountInvalid'])).toBeTruthy()
    expect(amountField?.textContent).toContain(dictionary['payment_gateways.errors.amountInvalid'])
    expect(screen.queryByText(dictionary['payment_gateways.reconciliation.resolveError'])).toBeNull()
    expect(mockFlash).not.toHaveBeenCalledWith(expect.anything(), 'success')
  },
)

it.each(['abc', '12,5,0'])(
  'shows the Polish field validation message under Dokładna kwota for malformed input %s',
  async (invalidAmount) => {
    const view = await showForm(plDictionary)
    await fillEvidence(plDictionary)
    fireEvent.change(screen.getByLabelText(/Dokładna kwota/), { target: { value: invalidAmount } })
    await act(async () => { fireEvent.submit(view.container.querySelector('form') as HTMLFormElement) })
    expect(mockCreate).not.toHaveBeenCalled()
    const amountField = screen.getByLabelText(/Dokładna kwota/).closest('[data-crud-field-id="refundAmount"]')
    expect(await screen.findByText(plDictionary['payment_gateways.errors.amountInvalid'])).toBeTruthy()
    expect(amountField?.textContent).toContain(plDictionary['payment_gateways.errors.amountInvalid'])
    expect(screen.queryByText(plDictionary['payment_gateways.reconciliation.resolveError'])).toBeNull()
  },
)

it.each(['0', '-12,50'])(
  'shows amountMustBePositive under Exact amount for non-positive amount %s',
  async (nonPositiveAmount) => {
    const view = await showForm()
    await fillEvidence()
    fireEvent.change(screen.getByLabelText(/Exact amount/), { target: { value: nonPositiveAmount } })
    await act(async () => { fireEvent.submit(view.container.querySelector('form') as HTMLFormElement) })
    expect(mockCreate).not.toHaveBeenCalled()
    expect(await screen.findByText(dictionary['payment_gateways.errors.amountMustBePositive'])).toBeTruthy()
  },
)

it('maps nested server 422 fieldErrors onto the Exact amount and Currency form fields', async () => {
  const serverError = Object.assign(new Error(dictionary['payment_gateways.reconciliation.errors.invalidPayload']), {
    status: 422,
    fieldErrors: {
      'refund.amount': dictionary['payment_gateways.errors.amountInvalid'],
      'refund.currencyCode': 'Invalid currency code',
    },
  })
  mockCreate.mockRejectedValueOnce(serverError)
  const view = await showForm()
  await fillEvidence()
  await act(async () => { fireEvent.submit(view.container.querySelector('form') as HTMLFormElement) })
  const amountField = screen.getByLabelText(/Exact amount/).closest('[data-crud-field-id="refundAmount"]')
  const currencyField = screen.getByLabelText(/Currency/).closest('[data-crud-field-id="currencyCode"]')
  expect(await screen.findByText(dictionary['payment_gateways.errors.amountInvalid'])).toBeTruthy()
  expect(amountField?.textContent).toContain(dictionary['payment_gateways.errors.amountInvalid'])
  expect(currencyField?.textContent).toContain('Invalid currency code')
})

it('shows the mismatch error message when a valid decimal amount does not match the captured total', async () => {
  mockCreate.mockRejectedValueOnce(
    Object.assign(new Error(plDictionary['payment_gateways.reconciliation.errors.evidenceMismatch']), {
      status: 409,
      code: 'payment_reconciliation_evidenceMismatch',
    }),
  )
  const view = await showForm(plDictionary)
  await fillEvidence(plDictionary)
  fireEvent.change(screen.getByLabelText(/Dokładna kwota/), { target: { value: '49,99' } })
  await act(async () => { fireEvent.submit(view.container.querySelector('form') as HTMLFormElement) })
  await waitFor(() => expect(mockCreate).toHaveBeenCalledWith(
    `payment_gateways/reconciliations/${row.id}/resolve`,
    expect.objectContaining({ refund: { amount: '49.99', currencyCode: 'USD' } }),
    expect.anything(),
  ))
  expect(await screen.findByText(plDictionary['payment_gateways.reconciliation.errors.evidenceMismatch'])).toBeTruthy()
  expect(mockFlash).not.toHaveBeenCalledWith(expect.anything(), 'success')
})
