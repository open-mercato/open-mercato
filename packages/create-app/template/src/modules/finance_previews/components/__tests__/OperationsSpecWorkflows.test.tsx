/** @jest-environment jsdom */
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import copy from '../../data/operations-spec-copy.json'
import type { FormValues, JournalLine } from '../../lib/operations-spec'
import { OperationsSpecWorkflows } from '../OperationsSpecWorkflows'

type Form = { formId: string; initialValues: FormValues; onSubmit: (values: FormValues) => void }
type Row = { id: string }
type Action = { id: string; cell: (props: { row: { original: Row } }) => React.ReactNode }
const mockForms = new Map<string, Form>()
const mockRows = new Map<string, Row>()

jest.mock('../FinanceCrudForm', () => ({
  FinanceCrudForm: (props: Form) => {
    mockForms.set(props.formId, props)
    return null
  },
}))
jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ data, columns }: { data: Row[]; columns: Action[] }) => {
    const action = columns.find((column) => column.id === 'action')
    return data.map((original) => {
      mockRows.set(original.id, original)
      return action
        ? <div key={original.id} data-testid={original.id}>{action.cell({ row: { original } })}</div>
        : null
    })
  },
}))

function renderWorkflow(screenId: string) {
  return render(
    <I18nProvider locale="pl" dict={{}}>
      <OperationsSpecWorkflows screenId={screenId} goTo={jest.fn()} />
    </I18nProvider>,
  )
}

function submit(id: string, patch: FormValues = {}) {
  const form = mockForms.get(id)!
  act(() => form.onSubmit({ ...form.initialValues, ...patch }))
}

afterEach(() => {
  cleanup()
  sessionStorage.clear()
  mockForms.clear()
  mockRows.clear()
})

it('books the difference between rounded carrying values with opposite signs for receivables and payables', () => {
  renderWorkflow('s51')
  submit('operations-fx-form', { arOpen: 1.05, arBooked: 4.28, apOpen: 1.05, apBooked: 4.28, rate: 4.34 })
  expect(mockRows.get('ar')).toMatchObject({ booked: 4.49, valued: 4.56, delta: 0.07 })
  expect(mockRows.get('ap')).toMatchObject({ booked: 4.49, valued: 4.56, delta: -0.07 })
  fireEvent.click(screen.getByText(copy.fx.post))
  const run = JSON.parse(sessionStorage.getItem('finance-preview-operations-fx-v1')!).runs[0]
  expect(run).toMatchObject({ gain: 0.07, loss: 0.07 })
  expect(run.journal).toEqual(expect.arrayContaining([
    expect.objectContaining({ account: '201', debit: 0.07 }),
    expect.objectContaining({ account: '202', credit: 0.07 }),
  ]))
})

function openMatch() {
  renderWorkflow('s52')
  submit('operations-bank-statement')
  fireEvent.click(within(screen.getByTestId('eur')).getByRole('button'))
}

it.each([[3000, 13020], [0, 10]])('rejects inconsistent settlement of %s with %s unallocated', (settled, overpayment) => {
  openMatch()
  expect(() => submit('operations-bank-match', { settled, overpayment })).toThrow(copy.bank.allocationError)
  expect(JSON.parse(sessionStorage.getItem('finance-preview-operations-bank-v1')!).matches).toEqual([])
})

it.each([
  [0, 13020, 8000, 0],
  [3000, 100, 5000, 80],
  [3000, 0, 5000, 180],
])('reconciles an invoice settlement of %s with %s unallocated', (settled, overpayment, remaining, gainLoss) => {
  openMatch()
  submit('operations-bank-match', { settled, overpayment, rate: 4.28 })
  fireEvent.click(screen.getByText(copy.bank.confirm))
  const match = JSON.parse(sessionStorage.getItem('finance-preview-operations-bank-v1')!).matches[0]
  expect(match).toMatchObject({ amount: 13020, settled, overpayment, remaining, gainLoss })
  const journal: JournalLine[] = match.journal
  expect(journal.reduce((sum, line) => sum + line.debit - line.credit, 0)).toBe(0)
  if (settled === 0) expect(journal.map((line) => line.account)).toEqual(['130-01', '249'])
})
