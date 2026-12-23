/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import type { ContactPointParentChange } from '../../../../../components/detail/contactPointsFlow'
import CompanyDetailV2Page from '../page'
import { clearAllOperations, markUndoSuccess, pushOperation, setOperationOwner } from '@open-mercato/ui/backend/operations/store'

const readApiResultOrThrowMock = jest.fn()
const mockBuildCompanyEditPayload = jest.fn()
const apiCallOrThrowMock = jest.fn()
const mockReportTelemetryError = jest.fn()
const mockEndEmployment = jest.fn()
const mockCreateCompanyEditFields = jest.fn((..._args: unknown[]) => [])
let mockGrantedFeatures: string[] | null = null
let mockSelectedOrganization: string | null = 'org-1'
let mockScopeVersion = 0
const scopedDeleteHeaderCalls: Array<Record<string, string>> = []
const companyDetailTabsPropsCapture: {
  current: {
    activeTab?: string
    onTabChange?: (tab: string) => void
    injectedTabs?: Array<{ id: string; label: string; priority?: number }>
  } | null
} = { current: null }
let activeTabParam: string | null = 'activity-log'
let injectedTabWidgets: Array<Record<string, unknown>> = []
let mockPeopleRefresh: (() => Promise<void> | void) | undefined
let mockContactPointParentChange: ((change: ContactPointParentChange) => Promise<void>) | undefined

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))

const mockRouterReplace = jest.fn()

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: mockRouterReplace }),
  useSearchParams: () => ({
    get: (key: string) => (key === 'tab' ? activeTabParam : null),
    toString: () => (activeTabParam ? `tab=${activeTabParam}` : ''),
  }),
  usePathname: () => '/backend/customers/companies-v2/test',
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  AttachmentsSection: ({
    entityId,
    recordId,
    title,
    description,
  }: {
    entityId: string
    recordId: string | null
    title?: string
    description?: string
  }) => (
    <div data-testid="attachments-section">
      {entityId}:{recordId}:{title}:{description}
    </div>
  ),
  ErrorMessage: ({ label, action }: { label: string; action?: React.ReactNode }) => <div role="alert" data-testid="error-message">{label}{action}</div>,
  LoadingMessage: ({ label }: { label: string }) => <div>{label}</div>,
  RecordNotFoundState: ({ label }: { label: string }) => <div data-testid="record-not-found">{label}</div>,
}))

jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props}>{children}</button>,
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  updateCrud: jest.fn(),
  deleteCrud: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCallOrThrow: (...args: unknown[]) => apiCallOrThrowMock(...args),
  readApiResultOrThrow: (...args: unknown[]) => readApiResultOrThrowMock(...args),
  withScopedApiRequestHeaders: <T,>(headers: Record<string, string>, run: () => Promise<T>) => {
    scopedDeleteHeaderCalls.push(headers)
    return run()
  },
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn(async () => true), ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  InjectionSpot: () => null,
  useInjectionWidgets: () => ({ widgets: injectedTabWidgets }),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async <T,>({ operation }: { operation: () => Promise<T> }) => operation(),
    retryLastMutation: async () => true,
  }),
}))

jest.mock('@open-mercato/shared/lib/i18n/translate', () => ({
  createTranslatorWithFallback: () => (_key: string, fallback?: string) => fallback ?? '',
}))

const crudFormPropsCapture: { current: Record<string, unknown> | null } = { current: null }
jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: Record<string, unknown>) => {
    crudFormPropsCapture.current = props
    return <div>form</div>
  },
}))

jest.mock('@open-mercato/ui/backend/crud/CollapsibleZoneLayout', () => ({
  CollapsibleZoneLayout: ({ zone1, zone2 }: { zone1: React.ReactNode; zone2: React.ReactNode }) => (
    <div>{zone1}{zone2}</div>
  ),
}))

jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({
  createCrudFormError: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/BackendChromeProvider'),
  useBackendChrome: () => ({
    payload: mockGrantedFeatures ? { grantedFeatures: mockGrantedFeatures } : null,
    isLoading: false,
    isReady: true,
    refresh: async () => {},
  }),
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeDetail: () => ({ organizationId: mockSelectedOrganization }),
  useOrganizationScopeVersion: () => mockScopeVersion,
}))

jest.mock('#generated/entities.ids.generated', () => ({
  E: { customers: { customer_entity: 'e1', customer_company_profile: 'e2' } },
}))

jest.mock('../../../../../components/formConfig', () => ({
  createCompanyEditSchema: () => ({}),
  createCompanyEditFields: (...args: unknown[]) => mockCreateCompanyEditFields(...args),
  createCompanyDaneFiremyGroups: () => [],
  mapCompanyOverviewToFormValues: (overview: { parentCompanyId?: string }) => ({ parentCompanyId: overview.parentCompanyId ?? '' }),
  buildCompanyEditPayload: (...args: unknown[]) => mockBuildCompanyEditPayload(...args),
}))

jest.mock('../../../../../components/identifiers/CompanyIdentifiersSection', () => ({
  __esModule: true,
  default: () => <input aria-label="Identifier draft" />,
}))

jest.mock('../../../../../components/detail/CompanyDetailHeader', () => ({
  CompanyDetailHeader: () => <div>header</div>,
}))

jest.mock('../../../../../components/detail/ContactPointsSection', () => ({
  ContactPointsSection: ({ onParentVersionChanged }: { onParentVersionChanged: (change: ContactPointParentChange) => Promise<void> }) => {
    mockContactPointParentChange = onParentVersionChanged
    return <div>contact-points</div>
  },
}))

jest.mock('../../../../../components/detail/CompanyKpiBar', () => ({
  CompanyKpiBar: () => <div>kpis</div>,
}))

jest.mock('../../../../../components/detail/CompanyDetailTabs', () => ({
  COMPANY_DETAIL_TAB_IDS: jest.requireActual<typeof import('../../../../../components/detail/CompanyDetailTabs')>('../../../../../components/detail/CompanyDetailTabs').COMPANY_DETAIL_TAB_IDS,
  resolveLegacyTab: (tab?: string | null) => {
    if (tab === 'activity-log' || tab === 'files' || tab === 'hierarchy' || tab === 'contact-points' || tab === 'identifiers') {
      return tab
    }
    return 'people'
  },
  CompanyDetailTabs: ({
    children,
    activeTab,
    onTabChange,
    injectedTabs,
    peopleCount,
  }: {
    children: React.ReactNode
    activeTab?: string
    onTabChange?: (tab: string) => void
    injectedTabs?: Array<{ id: string; label: string; priority?: number }>
    peopleCount?: number
  }) => {
    companyDetailTabsPropsCapture.current = { activeTab, onTabChange, injectedTabs }
    return <div><span data-testid="company-people-count">{peopleCount}</span>{children}</div>
  },
}))

jest.mock('../../../../../components/detail/ActivityLogTab', () => ({
  ActivityLogTab: ({
    entityType,
    entityId,
    onEditActivity,
    onScheduleRequested,
    onMarkDone,
  }: {
    entityType?: string
    entityId: string
    onEditActivity: (activity: Record<string, unknown>) => void
    onScheduleRequested: () => void
    onMarkDone?: (id: string) => void
  }) => (
    <div>
      <div data-testid="activity-log-scope">{entityType}:{entityId}</div>
      <button type="button" onClick={() => onMarkDone?.('activity-1')}>
        mark-done
      </button>
      <button
        type="button"
        onClick={() => onEditActivity({ id: 'activity-1', interactionType: 'meeting', title: 'Existing meeting', scheduledAt: '2026-04-20T09:00:00.000Z' })}
      >
        edit-activity
      </button>
      <button type="button" onClick={onScheduleRequested}>
        schedule-new
      </button>
    </div>
  ),
}))

jest.mock('../../../../../components/detail/ScheduleActivityDialog', () => ({
  ScheduleActivityDialog: ({
    open,
    onClose,
    editData,
  }: {
    open: boolean
    onClose: () => void
    editData: { id?: string } | null
  }) =>
    open ? (
      <div>
        <div data-testid="schedule-dialog-mode">{editData ? 'edit' : 'create'}</div>
        <button type="button" onClick={onClose}>
          close-schedule-dialog
        </button>
      </div>
    ) : null,
}))

jest.mock('../../../../../components/detail/DealsSection', () => ({
  DealsSection: () => <div>deals</div>,
}))

jest.mock('../../../../../components/detail/usePeopleAccess', () => ({
  usePeopleAccess: () => ({ canViewPeople: true, isReady: true }),
}))

jest.mock('../../../../../components/detail/CompanyHierarchySection', () => ({
  CompanyHierarchySection: ({ companyId, refreshKey, onSetParent }: { companyId: string; refreshKey: number; onSetParent?: () => void }) => (
    <div data-testid="hierarchy" data-can-set-parent={Boolean(onSetParent)}>{companyId}:{refreshKey}</div>
  ),
}))

jest.mock('../../../../../components/detail/CompanyPeopleSection', () => ({
  CompanyPeopleSection: ({ onDataRefresh }: { onDataRefresh?: () => Promise<void> | void }) => {
    mockPeopleRefresh = onDataRefresh
    return (
      <div>
        <span>people</span>
        <button type="button" onClick={async () => {
          await mockEndEmployment()
          await onDataRefresh?.()
        }}>
          End employment
        </button>
      </div>
    )
  },
}))

jest.mock('../../../../../components/detail/ComingSoonPlaceholder', () => ({
  ComingSoonPlaceholder: ({ label }: { label: string }) => <div>{label}</div>,
}))

jest.mock('../../../../../components/detail/ChangelogTab', () => ({
  ChangelogTab: () => <div>changelog</div>,
}))

function undoInteractionOperation(id: string) {
  act(() => {
    setOperationOwner('user', { tenantId: 'tenant', organizationId: 'organization' })
    pushOperation({
      id,
      undoToken: `token-${id}`,
      commandId: 'customers.interactions.complete',
      actionLabel: null,
      resourceKind: 'customers.interaction',
      resourceId: 'interaction-1',
      executedAt: new Date().toISOString(),
    })
  })
  act(() => {
    markUndoSuccess(`token-${id}`)
  })
}

describe('CompanyDetailV2Page', () => {
  beforeEach(() => {
    act(() => {
      clearAllOperations()
    })
    activeTabParam = 'activity-log'
    mockSelectedOrganization = 'org-1'
    mockScopeVersion = 0
    injectedTabWidgets = []
    companyDetailTabsPropsCapture.current = null
    mockReportTelemetryError.mockReset()
    mockPeopleRefresh = undefined
    mockEndEmployment.mockReset().mockResolvedValue({ ok: true })
    mockCreateCompanyEditFields.mockClear()
    mockGrantedFeatures = [
      'customers.companies.manage',
      'customers.interactions.view',
      'customers.interactions.manage',
      'customers.activities.view',
      'customers.activities.manage',
      'attachments.view',
      'attachments.manage',
      'audit_logs.view_self',
      'messages.compose',
    ]
    readApiResultOrThrowMock.mockReset()
    readApiResultOrThrowMock.mockResolvedValue({
      company: {
        id: 'company-123',
        displayName: 'Acme Corp',
        nextInteractionAt: null,
        nextInteractionName: null,
      },
      interactionMode: 'legacy',
      tags: [],
      todos: [],
      people: [],
      deals: [],
      interactions: [
        {
          id: 'activity-1',
          status: 'planned',
          interactionType: 'meeting',
          title: 'Existing meeting',
          scheduledAt: '2026-04-20T09:00:00.000Z',
        },
      ],
    })
  })

  describe('interaction undo', () => {
    const companyReads = () => readApiResultOrThrowMock.mock.calls
      .filter(([url]) => url === '/api/customers/companies/company-123').length

    it('reloads the company when an activity is undone while the activity log is closed', async () => {
      activeTabParam = 'hierarchy'
      renderWithProviders(<CompanyDetailV2Page params={{ id: 'company-123' }} />)
      await waitFor(() => expect(companyReads()).toBe(1))
      expect(companyDetailTabsPropsCapture.current?.activeTab).toBe('hierarchy')
      undoInteractionOperation('undo-company-closed-tab')
      await waitFor(() => expect(companyReads()).toBe(2))
    })

    it('leaves the undo refresh to the mounted activity log', async () => {
      renderWithProviders(<CompanyDetailV2Page params={{ id: 'company-123' }} />)
      await waitFor(() => expect(companyReads()).toBe(1))
      expect(companyDetailTabsPropsCapture.current?.activeTab).toBe('activity-log')
      undoInteractionOperation('undo-company-open-tab')
      await act(async () => { await Promise.resolve() })
      expect(companyReads()).toBe(1)
    })
  })

  it('resets edit state before opening a new schedule dialog', async () => {
    renderWithProviders(<CompanyDetailV2Page params={{ id: 'company-123' }} />)

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'edit-activity' })).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: 'edit-activity' }))
    expect(screen.getByTestId('schedule-dialog-mode')).toHaveTextContent('edit')

    fireEvent.click(screen.getByRole('button', { name: 'close-schedule-dialog' }))
    await waitFor(() => {
      expect(screen.queryByTestId('schedule-dialog-mode')).not.toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: 'schedule-new' }))
    expect(screen.getByTestId('schedule-dialog-mode')).toHaveTextContent('create')
  })

  it('scopes the shared activity log to the company and wires mark done through the guarded runner (#7494)', async () => {
    renderWithProviders(<CompanyDetailV2Page params={{ id: 'company-123' }} />)

    await waitFor(() => {
      expect(screen.getByTestId('activity-log-scope')).toHaveTextContent('company:company-123')
    })
    await waitFor(() => {
      expect(readApiResultOrThrowMock).toHaveBeenCalledWith(
        expect.stringContaining('/api/customers/interactions?entityId=company-123&excludeStatus='),
      )
    })
    expect(readApiResultOrThrowMock).not.toHaveBeenCalledWith(expect.stringContaining('dealId='))

    fireEvent.click(screen.getByRole('button', { name: 'mark-done' }))
    await waitFor(() => {
      expect(apiCallOrThrowMock).toHaveBeenCalledWith(
        '/api/customers/interactions/complete',
        expect.objectContaining({ method: 'POST' }),
      )
    })
  })

  it('keeps the identifier draft on delayed initial selection and resets it on a tenant switch', async () => {
    activeTabParam = 'identifiers'
    mockGrantedFeatures = ['customers.*']
    mockSelectedOrganization = null
    const renderPage = () => <CompanyDetailV2Page params={{ id: 'company-123' }} />
    const view = renderWithProviders(renderPage())
    const draft = await screen.findByRole('textbox', { name: 'Identifier draft' })
    fireEvent.change(draft, { target: { value: 'PL 001-23' } })
    mockSelectedOrganization = 'org-1'
    view.rerender(renderPage())
    expect(screen.getByRole('textbox', { name: 'Identifier draft' })).toHaveValue('PL 001-23')
    mockScopeVersion += 1
    view.rerender(renderPage())
    expect(screen.getByRole('textbox', { name: 'Identifier draft' })).toHaveValue('')
  })

  it.each([
    { manage: true, canEdit: true, level: 'editable', expected: true },
    { manage: false, canEdit: true, level: 'editable', expected: false },
    { manage: true, canEdit: false, level: 'editable', expected: false },
    { manage: true, canEdit: true, level: 'read_only', expected: false },
    { manage: true, canEdit: true, level: 'hidden', expected: false },
  ])('gates the parent shortcut for manage=$manage, canEdit=$canEdit, field=$level', async ({ manage, canEdit, level, expected }) => {
    activeTabParam = 'hierarchy'
    mockGrantedFeatures = manage ? ['customers.companies.manage'] : ['customers.companies.view']
    readApiResultOrThrowMock.mockResolvedValue({
      company: { id: 'child', displayName: 'Child', organizationId: 'org-1', _access: { canEdit } },
      profile: { _access: { fields: { parent_company_id: level } } },
      people: [], tags: [],
    })
    renderWithProviders(<CompanyDetailV2Page params={{ id: 'child' }} />)
    expect(await screen.findByTestId('hierarchy')).toHaveAttribute('data-can-set-parent', String(expected))
  })

  it('opens a hierarchy deep link and refreshes it after saving against the initial parent', async () => {
    activeTabParam = 'hierarchy'
    readApiResultOrThrowMock.mockResolvedValue({
      company: { id: 'child', displayName: 'Child' }, parentCompanyId: 'old-parent', people: [], tags: [],
    })
    mockBuildCompanyEditPayload.mockReturnValue({})
    renderWithProviders(<CompanyDetailV2Page params={{ id: 'child' }} />)
    expect(await screen.findByTestId('hierarchy')).toHaveTextContent('child:0')
    const values = { id: 'child', parentCompanyId: 'new-parent' }
    const submit = crudFormPropsCapture.current?.onSubmit as (record: typeof values) => Promise<void>
    await act(() => submit(values))
    expect(mockBuildCompanyEditPayload).toHaveBeenCalledWith(values, 'org-1', expect.anything(), { initialParentCompanyId: 'old-parent' })
    expect(screen.getByTestId('hierarchy')).toHaveTextContent('child:1')
  })

  it('renders the shared attachments section on the files tab', async () => {
    activeTabParam = 'files'

    renderWithProviders(<CompanyDetailV2Page params={{ id: 'company-123' }} />)

    await waitFor(() => {
      expect(screen.getByTestId('attachments-section')).toHaveTextContent(
        'e1:company-123:Files:',
      )
    })
  })

  it('sends no interactions request while a non-activity tab is open (#7494)', async () => {
    activeTabParam = 'files'

    renderWithProviders(<CompanyDetailV2Page params={{ id: 'company-123' }} />)

    await waitFor(() => {
      expect(screen.getByTestId('attachments-section')).toBeInTheDocument()
    })
    expect(readApiResultOrThrowMock).not.toHaveBeenCalledWith(
      expect.stringContaining('/api/customers/interactions'),
    )
  })

  it('passes injected tab priority through to CompanyDetailTabs', async () => {
    injectedTabWidgets = [{
      widgetId: 'crm.overview',
      placement: { kind: 'tab', groupId: 'crm.overview', priority: 1000 },
      module: { metadata: { title: 'Overview' }, Widget: () => <div>overview</div> },
    }]

    renderWithProviders(<CompanyDetailV2Page params={{ id: 'company-123' }} />)

    await waitFor(() => {
      expect(companyDetailTabsPropsCapture.current?.injectedTabs).toEqual([
        { id: 'crm.overview', label: 'Overview', priority: 1000 },
      ])
    })
  })

  it.each([
    [['customers.companies.view'], true],
    [['customers.*'], false],
  ])('makes company types read-only unless the granted features %j allow managing companies', async (features, readOnly) => {
    mockGrantedFeatures = features
    readApiResultOrThrowMock.mockResolvedValue({
      company: { id: 'company-123', displayName: 'Acme Corp', relationshipType: ['investor'] },
      interactionMode: 'legacy',
      tags: [],
      todos: [],
      people: [],
      deals: [],
      interactions: [],
    })

    renderWithProviders(<CompanyDetailV2Page params={{ id: 'company-123' }} />)

    await waitFor(() => {
      expect(mockCreateCompanyEditFields).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ includeRelationshipTypes: true, readOnlyRelationshipTypes: readOnly }),
      )
    })
  })

  it('passes company.updatedAt to CrudForm as optimisticLockUpdatedAt (PR #1981)', async () => {
    activeTabParam = 'activity-log'
    crudFormPropsCapture.current = null
    readApiResultOrThrowMock.mockResolvedValue({
      company: {
        id: 'company-123',
        displayName: 'Acme Corp',
        updatedAt: '2026-05-25T11:00:00.000Z',
        nextInteractionAt: null,
        nextInteractionName: null,
      },
      interactionMode: 'legacy',
      tags: [],
      todos: [],
      people: [],
      deals: [],
      interactions: [],
    })

    renderWithProviders(<CompanyDetailV2Page params={{ id: 'company-123' }} />)

    await waitFor(() => {
      expect(crudFormPropsCapture.current).not.toBeNull()
    })
    expect(crudFormPropsCapture.current?.optimisticLockUpdatedAt).toBe(
      '2026-05-25T11:00:00.000Z',
    )
  })

  it.each([
    { features: ['customers.companies.view', 'customers.people.manage'], canEdit: true },
    { features: ['*'], canEdit: false },
    { features: null, canEdit: true },
  ])('prevents company writes with features $features and record canEdit=$canEdit', async ({ features, canEdit }) => {
    mockGrantedFeatures = features
    readApiResultOrThrowMock.mockResolvedValue({
      company: { id: 'company-123', displayName: 'Acme Corp', _access: { canEdit }, relationshipType: ['investor'] },
      interactionMode: 'legacy',
      tags: [],
      todos: [],
      people: [],
      deals: [],
      interactions: [],
    })
    crudFormPropsCapture.current = null
    const { updateCrud, deleteCrud } = jest.requireMock('@open-mercato/ui/backend/utils/crud')
    updateCrud.mockClear()
    deleteCrud.mockClear()

    renderWithProviders(<CompanyDetailV2Page params={{ id: 'company-123' }} />)

    await waitFor(() => expect(crudFormPropsCapture.current?.readOnly).toBe(true))
    expect(crudFormPropsCapture.current?.readOnlyDisplay).toBe('fields')
    expect(crudFormPropsCapture.current?.customFieldsManageMode).toBe('hidden')
    expect(mockCreateCompanyEditFields).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ includeRelationshipTypes: true, readOnlyRelationshipTypes: true }),
    )
    const submit = crudFormPropsCapture.current?.onSubmit as (values: { displayName: string }) => Promise<void>
    const remove = crudFormPropsCapture.current?.onDelete as () => Promise<void>
    await submit({ displayName: 'Edited company' })
    await remove()

    expect(updateCrud).not.toHaveBeenCalled()
    expect(deleteCrud).not.toHaveBeenCalled()
  })

  it('sends the optimistic-lock header on company delete (PR #2055 QA)', async () => {
    activeTabParam = 'activity-log'
    crudFormPropsCapture.current = null
    scopedDeleteHeaderCalls.length = 0
    const deleteCrudMock = jest.requireMock('@open-mercato/ui/backend/utils/crud').deleteCrud as jest.Mock
    deleteCrudMock.mockReset().mockResolvedValue({ ok: true })
    readApiResultOrThrowMock.mockResolvedValue({
      company: {
        id: 'company-789',
        displayName: 'Delete Me Inc',
        updatedAt: '2026-05-28T09:30:00.000Z',
        nextInteractionAt: null,
        nextInteractionName: null,
      },
      interactionMode: 'legacy',
      tags: [],
      todos: [],
      people: [],
      deals: [],
      interactions: [],
    })

    renderWithProviders(<CompanyDetailV2Page params={{ id: 'company-789' }} />)

    await waitFor(() => {
      expect(crudFormPropsCapture.current).not.toBeNull()
    })

    const onDelete = crudFormPropsCapture.current?.onDelete as (() => Promise<void>) | undefined
    expect(typeof onDelete).toBe('function')
    await onDelete!()

    expect(deleteCrudMock).toHaveBeenCalledTimes(1)
    expect(scopedDeleteHeaderCalls).toContainEqual({
      [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-05-28T09:30:00.000Z',
    })
  })

  it('passes undefined when the loaded company has no updatedAt (graceful fallback)', async () => {
    activeTabParam = 'activity-log'
    crudFormPropsCapture.current = null
    readApiResultOrThrowMock.mockResolvedValue({
      company: {
        id: 'company-456',
        displayName: 'Without Timestamp',
        nextInteractionAt: null,
        nextInteractionName: null,
      },
      interactionMode: 'legacy',
      tags: [],
      todos: [],
      people: [],
      deals: [],
      interactions: [],
    })

    renderWithProviders(<CompanyDetailV2Page params={{ id: 'company-456' }} />)

    await waitFor(() => {
      expect(crudFormPropsCapture.current).not.toBeNull()
    })
    expect(crudFormPropsCapture.current?.optimisticLockUpdatedAt).toBeUndefined()
  })

  it('shows the localized not-found state — not the raw server error text — when the id is malformed (400, #6158)', async () => {
    readApiResultOrThrowMock.mockReset()
    readApiResultOrThrowMock.mockRejectedValue(
      Object.assign(new Error('Invalid company id'), { status: 400 }),
    )

    renderWithProviders(<CompanyDetailV2Page params={{ id: 'not-a-valid-uuid' }} />)

    await waitFor(() => {
      expect(screen.getByTestId('record-not-found')).toBeInTheDocument()
    })
    expect(screen.queryByText(/Invalid company id/i)).not.toBeInTheDocument()
    expect(screen.queryByTestId('error-message')).not.toBeInTheDocument()
  })

  it.each<[string, ContactPointParentChange]>([
    ['promotion', { source: 'write', entityUpdatedAt: '2026-12-08T00:00:01.000Z', projectionChanged: ['email'] }],
    ['own reconciliation', {
      source: 'reconcile', previousEntityUpdatedAt: '2026-12-08T00:00:00.000Z', entityUpdatedAt: '2026-12-08T00:00:01.000Z',
      projection: { email: 'old@example.org', phone: null },
    }],
  ])('keeps the page and dirty draft on a failed contact-point reload and still applies the draft decision after a %s', async (scenario, change) => {
    activeTabParam = 'contact-points'
    crudFormPropsCapture.current = null
    mockContactPointParentChange = undefined
    readApiResultOrThrowMock.mockResolvedValueOnce({
      company: { id: 'company-123', displayName: 'Acme Corp', updatedAt: '2026-12-08T00:00:00.000Z', primaryEmail: 'old@example.org' },
      counts: { people: 0 }, interactionMode: 'legacy', tags: [], todos: [], people: [], deals: [], interactions: [],
    })
    renderWithProviders(<CompanyDetailV2Page params={{ id: 'company-123' }} />)
    await waitFor(() => expect(mockContactPointParentChange).toBeDefined())
    await waitFor(() => expect(crudFormPropsCapture.current?.onDirtyChange).toBeDefined())
    const failure = Object.assign(new Error('Reload failed'), { status: 500 })
    const reload = Promise.withResolvers<never>()
    readApiResultOrThrowMock.mockReturnValueOnce(reload.promise)
    let pending!: Promise<void>
    act(() => {
      pending = mockContactPointParentChange!(change)
    })
    act(() => {
      (crudFormPropsCapture.current?.onDirtyChange as (dirty: boolean) => void)(true)
    })
    await act(async () => {
      reload.reject(failure)
      await pending
    })
    expect(await screen.findByText(/Could not refresh company details\./)).toBeInTheDocument()
    expect(screen.getByText('contact-points')).toBeInTheDocument()
    expect(mockReportTelemetryError).toHaveBeenCalledWith(failure, expect.objectContaining({ code: 'customers.company_overview_refresh_failed' }))
    if (scenario === 'promotion') {
      expect(screen.getByText('customers.contactPoints.projectionChanged')).toBeInTheDocument()
      expect(crudFormPropsCapture.current?.optimisticLockUpdatedAt).toBe('2026-12-08T00:00:00.000Z')
    } else {
      expect(screen.queryByText('customers.contactPoints.projectionChanged')).toBeNull()
      expect(crudFormPropsCapture.current?.optimisticLockUpdatedAt).toBe('2026-12-08T00:00:01.000Z')
    }
  })

  describe('People tab overview refresh', () => {
    function overview(id: string, people: number) {
      return { company: { id, displayName: id }, counts: { people }, tags: [], people: [] }
    }

    beforeEach(() => {
      activeTabParam = 'people'
    })

    it('keeps the newer count when refresh requests resolve out of order', async () => {
      let resolveOlder!: (response: ReturnType<typeof overview>) => void
      const olderResponse = new Promise<ReturnType<typeof overview>>((resolve) => { resolveOlder = resolve })
      readApiResultOrThrowMock
        .mockResolvedValueOnce(overview('company-123', 3))
        .mockReturnValueOnce(olderResponse)
        .mockResolvedValueOnce(overview('company-123', 1))
      renderWithProviders(<CompanyDetailV2Page params={{ id: 'company-123' }} />)
      expect(await screen.findByTestId('company-people-count')).toHaveTextContent('3')
      const refresh = mockPeopleRefresh!
      await act(async () => {
        void refresh()
        await refresh()
      })
      expect(screen.getByTestId('company-people-count')).toHaveTextContent('1')
      await act(async () => { resolveOlder(overview('company-123', 2)) })
      expect(screen.getByTestId('company-people-count')).toHaveTextContent('1')
    })

    it('ignores a refresh callback retained across navigation to a different company', async () => {
      readApiResultOrThrowMock
        .mockResolvedValueOnce(overview('company-123', 3))
        .mockResolvedValueOnce(overview('company-456', 9))
      const { rerender } = renderWithProviders(<CompanyDetailV2Page params={{ id: 'company-123' }} />)
      expect(await screen.findByTestId('company-people-count')).toHaveTextContent('3')
      const retainedRefresh = mockPeopleRefresh!

      rerender(<CompanyDetailV2Page params={{ id: 'company-456' }} />)
      await waitFor(() => expect(screen.getByTestId('company-people-count')).toHaveTextContent('9'))
      await act(async () => { await retainedRefresh() })
      expect(screen.getByTestId('company-people-count')).toHaveTextContent('9')
      expect(readApiResultOrThrowMock).toHaveBeenCalledTimes(2)
    })

    it('retries a failed overview refresh after a successful departure without repeating the write', async () => {
      const failure = Object.assign(new Error('[internal] refresh failed'), { status: 500 })
      readApiResultOrThrowMock
        .mockResolvedValueOnce(overview('company-123', 3))
        .mockRejectedValueOnce(failure)
        .mockResolvedValueOnce(overview('company-123', 2))
      renderWithProviders(<CompanyDetailV2Page params={{ id: 'company-123' }} />)
      expect(await screen.findByTestId('company-people-count')).toHaveTextContent('3')

      fireEvent.click(screen.getByRole('button', { name: 'End employment' }))
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not refresh company details.')
      expect(mockEndEmployment).toHaveBeenCalledTimes(1)
      expect(screen.getByTestId('company-people-count')).toHaveTextContent('3')
      expect(screen.getByText('people')).toBeInTheDocument()
      expect(mockReportTelemetryError).toHaveBeenCalledWith(failure, expect.objectContaining({
        module: 'customers',
        code: 'customers.company_overview_refresh_failed',
      }))

      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      await waitFor(() => expect(screen.getByTestId('company-people-count')).toHaveTextContent('2'))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(screen.getByText('people')).toBeInTheDocument()
      expect(mockEndEmployment).toHaveBeenCalledTimes(1)
    })
  })

  it('keeps a newly selected tab mounted when injected tabs load before searchParams catch up', async () => {
    activeTabParam = null
    mockGrantedFeatures = [
      'customers.companies.manage',
      'customers.deals.view',
      'customers.interactions.view',
    ]
    mockRouterReplace.mockReset()
    const { rerender } = renderWithProviders(<CompanyDetailV2Page params={{ id: 'company-123' }} />)

    await waitFor(() => {
      expect(companyDetailTabsPropsCapture.current?.activeTab).toBe('people')
    })

    act(() => {
      companyDetailTabsPropsCapture.current?.onTabChange?.('activity-log')
    })
    expect(await screen.findByTestId('activity-log-scope')).toBeInTheDocument()
    expect(mockRouterReplace).toHaveBeenCalledWith(
      '/backend/customers/companies-v2/test?tab=activity-log',
      { scroll: false },
    )

    // Simulate injected tabs arriving asynchronously while router.replace has not updated searchParams yet.
    injectedTabWidgets = [
      {
        widgetId: 'custom-injected-tab',
        placement: { groupId: 'custom-injected-tab', groupLabel: 'Custom Tab', priority: 10 },
        module: {
          metadata: { id: 'custom-injected-tab', title: 'Custom Tab', priority: 10 },
          Widget: () => <div>custom-tab-body</div>,
        },
      },
    ]
    rerender(<CompanyDetailV2Page params={{ id: 'company-123' }} />)

    expect(companyDetailTabsPropsCapture.current?.activeTab).toBe('activity-log')
    expect(screen.getByTestId('activity-log-scope')).toBeInTheDocument()
  })

  it('hides ungranted tabs and does not mount ActivityLogTab, AttachmentsSection, or ScheduleActivityDialog for a company viewer', async () => {
    activeTabParam = 'activity-log'
    mockGrantedFeatures = ['customers.companies.view']
    readApiResultOrThrowMock.mockResolvedValue({
      company: { id: 'company-123', displayName: 'Acme Corp' },
      interactionMode: 'canonical',
      tags: [],
      todos: [],
      people: [],
      deals: [],
      interactions: [],
    })

    renderWithProviders(<CompanyDetailV2Page params={{ id: 'company-123' }} />)

    await waitFor(() => {
      expect(crudFormPropsCapture.current?.readOnly).toBe(true)
    })
    expect(screen.queryByTestId('activity-log-scope')).not.toBeInTheDocument()
    expect(screen.queryByTestId('attachments-section')).not.toBeInTheDocument()
    expect(screen.queryByTestId('schedule-dialog-mode')).not.toBeInTheDocument()
    expect(readApiResultOrThrowMock).not.toHaveBeenCalledWith(
      expect.stringContaining('/api/customers/interactions'),
    )
  })
})
