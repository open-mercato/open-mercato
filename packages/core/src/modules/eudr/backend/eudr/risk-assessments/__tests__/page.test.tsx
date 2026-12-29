/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import EudrRiskAssessmentsPage from '../page'

let mockGrantedFeatures: string[] = []
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ isReady: true, payload: { grantedFeatures: mockGrantedFeatures } }),
}))

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }))
jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (key: string) => key
  return { useT: () => translate, useLocale: () => 'en' }
})
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({ useOrganizationScopeVersion: () => 0 }))
jest.mock('@open-mercato/ui/backend/hooks/useUrlSearchState', () => ({ useUrlSearchState: () => ['', jest.fn()] }))
jest.mock('@open-mercato/ui/backend/Page', () => ({ Page: React.Fragment, PageBody: React.Fragment }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/filters/ListEmptyState', () => ({
  ListEmptyState: ({ createHref }: { createHref?: string }) => createHref ? <a href={createHref}>Empty action</a> : null,
}))
jest.mock('@open-mercato/ui/backend/RowActions', () => ({}))
jest.mock('@open-mercato/ui/backend/conflicts', () => ({}))
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({ useConfirmDialog: () => ({}) }))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({ useGuardedMutation: () => ({}) }))
jest.mock('../../../../components/StatementRiskSection', () => ({}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn().mockResolvedValue({ ok: true, result: { items: [], total: 0, totalPages: 1 } }),
}))
jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ actions, emptyState, rowActions, onRowClick, columns }: {
    actions: React.ReactNode
    emptyState: React.ReactNode
    rowActions?: unknown
    onRowClick?: unknown
    columns: Array<{ cell: (context: { row: { original: Record<string, unknown> } }) => React.ReactNode }>
  }) => (
    <div data-testid="risk-list" data-actions={Boolean(rowActions)} data-clickable={Boolean(onRowClick)}>
      {actions}
      {emptyState}
      {columns[0].cell({ row: { original: { statementId: 'st-1', statementTitle: 'Spring' } } })}
    </div>
  ),
}))
jest.mock('@open-mercato/ui/primitives/date-picker', () => ({
  DatePicker: ({ id, onChange }: { id: string; onChange: (day: Date | null) => void }) => (
    <>
      <button id={id} type="button" onClick={() => onChange(new Date(2027, 0, 11))}>Pick</button>
      <button type="button" onClick={() => onChange(null)}>Clear</button>
    </>
  ),
}))

beforeEach(() => {
  mockGrantedFeatures = ['eudr.risk.view', 'eudr.statements.manage']
})

it('keeps statement navigation but hides restricted risk actions for a risk viewer', async () => {
  render(<EudrRiskAssessmentsPage />)
  expect(await screen.findByRole('link', { name: 'Spring' })).toHaveAttribute('href', '/backend/eudr/statements/st-1')
  expect(screen.getAllByRole('link')).toHaveLength(1)
  expect(screen.getByTestId('risk-list')).toHaveAttribute('data-actions', 'false')
  expect(screen.getByTestId('risk-list')).toHaveAttribute('data-clickable', 'false')
})

it('enables risk actions independently of permission to edit statements', async () => {
  mockGrantedFeatures = ['eudr.risk.*']
  render(<EudrRiskAssessmentsPage />)
  expect(await screen.findByRole('link', { name: 'Empty action' })).toHaveAttribute('href', '/backend/eudr/risk-assessments/create')
  expect(screen.getByRole('link', { name: 'eudr.riskAssessments.list.actions.create' })).toBeInTheDocument()
  expect(screen.getByText('Spring').closest('a')).toBeNull()
  expect(screen.getByTestId('risk-list')).toHaveAttribute('data-actions', 'true')
  expect(screen.getByTestId('risk-list')).toHaveAttribute('data-clickable', 'true')
})

it('filters through the entire selected calendar day and clears the cutoff', async () => {
  render(<EudrRiskAssessmentsPage />)
  const latestQuery = () => new URL(String(jest.mocked(apiCall).mock.calls.at(-1)?.[0]), 'http://localhost').searchParams
  fireEvent.click(screen.getByLabelText('eudr.riskAssessments.list.filters.reviewDueBefore'))
  await waitFor(() => expect(latestQuery().get('reviewDueBefore')).toBe('2027-01-11T23:59:59.999Z'))
  fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
  await waitFor(() => expect(latestQuery().has('reviewDueBefore')).toBe(false))
})
