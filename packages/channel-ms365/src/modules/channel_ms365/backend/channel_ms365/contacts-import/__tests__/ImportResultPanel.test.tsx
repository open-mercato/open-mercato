/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import '@testing-library/jest-dom'
import { screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { ImportResultPanel } from '../ImportResultPanel'
import type { ImportRecord, SubmittedImportItem } from '../types'

type CellContext = { row: { original: unknown } }
type MockColumn = { id: string; header?: string | (() => React.ReactNode); cell: (ctx: CellContext) => React.ReactNode }

let mockCustomersEnabled: boolean | null = true

jest.mock('@open-mercato/ui/backend/modules/useModuleEnabled', () => ({
  useModuleEnabled: () => mockCustomersEnabled,
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ columns, data }: { columns: MockColumn[]; data: Array<{ id: string }> }) => (
    <table>
      <tbody>
        {data.map((row) => (
          <tr key={row.id}>
            {columns.map((column) => <td key={column.id}>{column.cell({ row: { original: row } })}</td>)}
          </tr>
        ))}
      </tbody>
    </table>
  ),
}))

function completedRecord(): ImportRecord {
  return {
    id: 'import-1',
    status: 'completed',
    effectiveStatus: 'completed',
    itemCount: 1,
    createdCount: 1,
    skippedCount: 0,
    failedCount: 0,
    errorCode: null,
    effectiveErrorCode: null,
    progressJobId: null,
    createdAt: '2025-01-01T08:00:00.000Z',
    updatedAt: '2025-01-01T08:01:00.000Z',
    completedAt: '2025-01-01T08:01:00.000Z',
    recheckAfterMs: null,
    results: [{ index: 0, outcome: 'created', personEntityId: 'person-1', companyEntityId: 'company-1' }],
  }
}

function renderPanel() {
  return renderWithProviders(
    <ImportResultPanel record={completedRecord()} submitted={null} />,
  )
}

describe('ImportResultPanel', () => {
  it('links imported records to the CRM when the customers module is enabled', () => {
    mockCustomersEnabled = true
    renderPanel()
    expect(screen.getByRole('link', { name: /open imported people/i })).toHaveAttribute('href', '/backend/customers/people?ids=person-1')
    expect(screen.getByRole('link', { name: 'Person' })).toHaveAttribute('href', '/backend/customers/people-v2/person-1')
    expect(screen.getByRole('link', { name: 'Company' })).toHaveAttribute('href', '/backend/customers/companies-v2/company-1')
  })

  it('names rows from the submitted snapshot by index and explains possible duplicates without replaying them', () => {
    mockCustomersEnabled = true
    const record: ImportRecord = {
      ...completedRecord(),
      itemCount: 2,
      failedCount: 1,
      results: [
        { index: 0, outcome: 'created', personEntityId: 'person-1' },
        { index: 1, outcome: 'failed', code: 'possible_duplicate' },
      ],
    }
    const submitted: SubmittedImportItem[] = [
      { contactId: 'contact-1', company: { action: 'none' }, label: 'Ada Lovelace', decisionLabel: null },
      { contactId: 'contact-2', company: { action: 'none' }, label: 'Grace Hopper', decisionLabel: null },
    ]
    renderWithProviders(<ImportResultPanel record={record} submitted={submitted} />)
    expect(screen.getByText('Ada Lovelace')).toBeInTheDocument()
    expect(screen.getByText('Grace Hopper')).toBeInTheDocument()
    expect(screen.getByTestId('contacts-import-possible-duplicates')).toHaveTextContent('1 contacts may already be in the CRM')
    expect(screen.queryByRole('button', { name: /Import anyway/ })).not.toBeInTheDocument()
  })

  it('shows counts and outcomes without contact names when there is no snapshot', () => {
    mockCustomersEnabled = true
    const record: ImportRecord = {
      ...completedRecord(),
      effectiveStatus: 'failed',
      status: 'running',
      errorCode: null,
      effectiveErrorCode: 'abandoned',
      results: [{ index: 0, outcome: 'skipped_unreadable' }],
    }
    renderWithProviders(<ImportResultPanel record={record} submitted={null} />)
    expect(screen.getByText('Contact 1')).toBeInTheDocument()
    expect(screen.getByText('Skipped: Microsoft 365 refused to return this contact')).toBeInTheDocument()
    expect(screen.getByText('The import stopped responding and was abandoned. Contacts imported before that are kept.')).toBeInTheDocument()
  })

  it('renders no CRM links when the customers module is disabled', () => {
    mockCustomersEnabled = false
    renderPanel()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })
})
