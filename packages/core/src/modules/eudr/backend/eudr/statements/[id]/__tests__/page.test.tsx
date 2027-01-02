/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { updateCrud } from '@open-mercato/ui/backend/utils/crud'
import EditEudrStatementPage from '../page'

const apiCallMock = jest.fn()
let mockGrantedFeatures: string[] = []

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ isReady: true, payload: { grantedFeatures: mockGrantedFeatures } }),
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn() }),
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a {...props}>{children}</a>
  ),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ actions, onRowClick, columns }: {
    actions?: React.ReactNode
    onRowClick?: unknown
    columns: Array<{ cell: (context: { row: { original: Record<string, unknown> } }) => React.ReactNode }>
  }) => (
    <div data-testid="linked-evidence" data-clickable={Boolean(onRowClick)}>
      {actions}
      {columns[0].cell({ row: { original: { id: 'sub-1', supplierSnapshot: { displayName: 'Cocoa Farm' } } } })}
    </div>
  ),
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  ErrorMessage: ({ label }: { label: string }) => <div>{label}</div>,
  LoadingMessage: ({ label }: { label: string }) => <div>{label}</div>,
  RecordNotFoundState: ({ label }: { label: string }) => <div>{label}</div>,
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  updateCrud: jest.fn().mockResolvedValue({ ok: true }),
  deleteCrud: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({
  createCrudFormError: (message: string, fieldErrors?: Record<string, string>) =>
    Object.assign(new Error(message), { fieldErrors }),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

jest.mock('@open-mercato/ui/primitives/empty-state', () => ({
  EmptyState: () => null,
}))

jest.mock('@open-mercato/ui/primitives/status-badge', () => ({
  StatusBadge: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const stableTranslate = (key: string) => key
  return {
    useT: () => stableTranslate,
    useLocale: () => 'pl',
    I18nProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  }
})

const crudFormPropsCapture: { current: Record<string, unknown> | null } = { current: null }
jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: Record<string, unknown>) => {
    crudFormPropsCapture.current = props
    return <div>form</div>
  },
}))

jest.mock('../../../../../components/StatementLifecycleBar', () => ({
  StatementLifecycleBar: ({ hasUnsavedChanges }: { hasUnsavedChanges: boolean }) => (
    <div data-testid="lifecycle" data-dirty={hasUnsavedChanges} />
  ),
}))

jest.mock('../../../../../components/StatementReadinessChecklist', () => ({
  StatementReadinessChecklist: () => null,
}))

jest.mock('../../../../../components/PlotMapPreview', () => ({
  PlotMapPreview: () => null,
}))

jest.mock('../../../../../components/formConfig', () => ({
  OrderSelectField: () => null,
  ReferencedStatementsField: () => null,
  actorRoleOptions: () => [],
  activityTypeOptions: () => [],
  commodityOptions: () => [],
  statusBadgeVariant: () => 'neutral',
  translateEudrCrudError: (err: unknown) => err,
}))

function statementRecord(status: string) {
  return {
    id: 'statement-1',
    title: 'Statement 1',
    commodity: 'coffee',
    referenceNumber: null,
    verificationNumber: null,
    status,
    activityType: null,
    actorRole: null,
    referencedStatements: [],
    quantityKg: '132.500',
    supplementaryUnit: null,
    supplementaryQuantity: '5.125',
    orderId: null,
    submittedAt: null,
    referenceIssuedAt: null,
    orderSnapshot: null,
    notes: null,
    latestRisk: { id: 'risk-1', conclusion: 'negligible', overallTier: 'low', reviewDueAt: null },
    createdAt: '2026-08-01T09:00:00.000Z',
    updatedAt: '2026-08-01T10:00:00.000Z',
  }
}

async function renderDetailFor(status: string): Promise<void> {
  apiCallMock.mockImplementation(async (url: string) => {
    if (typeof url === 'string' && url.startsWith('/api/eudr/statements?')) {
      return { ok: true, result: { items: [statementRecord(status)] } }
    }
    return { ok: true, result: { items: [] } }
  })
  renderWithProviders(<EditEudrStatementPage params={{ id: 'statement-1' }} />)
  await waitFor(() => expect(crudFormPropsCapture.current).not.toBeNull())
}

describe('EditEudrStatementPage', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
    ;(updateCrud as jest.Mock).mockClear()
    mockGrantedFeatures = ['eudr.statements.manage', 'eudr.submissions.view', 'eudr.risk.view']
    crudFormPropsCapture.current = null
  })

  it('keeps linked suppliers and risk readable without offering restricted actions', async () => {
    await renderDetailFor('draft')
    expect(screen.getByText('Cocoa Farm').closest('a')).toBeNull()
    expect(screen.getByTestId('linked-evidence').getAttribute('data-clickable')).toBe('false')
    expect(screen.queryByRole('link', { name: 'eudr.statements.detail.addEvidence' })).toBeNull()
    expect(screen.getByText(/eudr\.conclusion\.negligible/)).toBeTruthy()
    expect(screen.queryByRole('link', { name: 'eudr.risk.statementSection.reassess' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'eudr.risk.statementSection.viewAssessment' })).toBeNull()
  })

  it('offers creation and navigation to managers with a wildcard grant', async () => {
    mockGrantedFeatures = ['eudr.*']
    await renderDetailFor('draft')
    expect(screen.getByRole('link', { name: 'eudr.statements.detail.addEvidence' }).getAttribute('href'))
      .toBe('/backend/eudr/evidence-submissions/create?statementId=statement-1')
    expect(screen.getByRole('link', { name: 'Cocoa Farm' }).getAttribute('href'))
      .toBe('/backend/eudr/evidence-submissions/sub-1')
    expect(screen.getByTestId('linked-evidence').getAttribute('data-clickable')).toBe('true')
    expect(screen.getByRole('link', { name: 'eudr.risk.statementSection.reassess' }).getAttribute('href'))
      .toBe('/backend/eudr/risk-assessments/create?statementId=statement-1')
    expect(screen.getByRole('link', { name: 'eudr.risk.statementSection.viewAssessment' }).getAttribute('href'))
      .toBe('/backend/eudr/risk-assessments/risk-1')
  })

  it('renders stored mass and supplementary quantities in the form locale', async () => {
    await renderDetailFor('draft')
    expect(crudFormPropsCapture.current?.initialValues).toMatchObject({
      quantityKg: '132,5',
      supplementaryQuantity: '5,125',
    })
  })

  it('keeps Delete available for a statement that can still be deleted', async () => {
    await renderDetailFor('draft')

    expect(crudFormPropsCapture.current?.deleteVisible).toBe(true)
  })

  it('blocks lifecycle actions while there are unsaved edits and restores them after undo', async () => {
    await renderDetailFor('draft')
    const onDirtyChange = crudFormPropsCapture.current?.onDirtyChange as (dirty: boolean) => void
    act(() => onDirtyChange(true))
    expect(screen.getByTestId('lifecycle').getAttribute('data-dirty')).toBe('true')
    act(() => onDirtyChange(false))
    expect(screen.getByTestId('lifecycle').getAttribute('data-dirty')).toBe('false')
  })

  it('hides Delete for an archived statement, which the server always refuses', async () => {
    await renderDetailFor('archived')

    expect(crudFormPropsCapture.current?.deleteVisible).toBe(false)
  })

  it('rejects quantityKg and supplementaryQuantity of 10^11 or more with field errors', async () => {
    await renderDetailFor('draft')
    const submit = crudFormPropsCapture.current?.onSubmit as (data: Record<string, unknown>) => Promise<void>
    await expect(submit({ ...statementRecord('draft'), quantityKg: '999999999999', supplementaryQuantity: '5' })).rejects.toMatchObject({
      message: 'eudr.errors.quantityTooLarge',
      fieldErrors: { quantityKg: 'eudr.errors.quantityTooLarge' },
    })
    await expect(submit({ ...statementRecord('draft'), quantityKg: '5', supplementaryQuantity: '1000000000000' })).rejects.toMatchObject({
      message: 'eudr.errors.quantityTooLarge',
      fieldErrors: { supplementaryQuantity: 'eudr.errors.quantityTooLarge' },
    })
    expect(updateCrud).not.toHaveBeenCalled()
  })

  it('submits maximum valid numeric(14,3) quantityKg and supplementaryQuantity', async () => {
    await renderDetailFor('draft')
    const submit = crudFormPropsCapture.current?.onSubmit as (data: Record<string, unknown>) => Promise<void>
    await submit({ ...statementRecord('draft'), quantityKg: '99999999999,999', supplementaryQuantity: '99999999999' })
    expect(updateCrud).toHaveBeenCalledWith(
      'eudr/statements',
      expect.objectContaining({
        quantityKg: 99_999_999_999.999,
        supplementaryQuantity: 99_999_999_999,
      }),
      expect.anything(),
    )
  })
})
