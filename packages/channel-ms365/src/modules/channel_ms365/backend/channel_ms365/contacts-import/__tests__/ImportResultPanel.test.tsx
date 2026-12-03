/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import '@testing-library/jest-dom'
import { screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { ImportResultPanel } from '../ImportResultPanel'
import type { ImportRecord } from '../types'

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
    progressJobId: null,
    createdAt: '2026-12-03T08:00:00.000Z',
    completedAt: '2026-12-03T08:01:00.000Z',
    results: [{ index: 0, outcome: 'created', personEntityId: 'person-1', companyEntityId: 'company-1' }],
  }
}

function renderPanel() {
  return renderWithProviders(
    <ImportResultPanel record={completedRecord()} submitted={null} importAnywayPending={false} onImportAnyway={jest.fn()} />,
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

  it('renders no CRM links when the customers module is disabled', () => {
    mockCustomersEnabled = false
    renderPanel()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })
})
