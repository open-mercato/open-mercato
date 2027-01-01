/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import type { SectionAction } from '../../../../../components/detail/types'
import type { ContactPointParentChange } from '../../../../../components/detail/contactPointsFlow'
import PersonDetailV2Page from '../page'
import { clearAllOperations, markUndoSuccess, pushOperation, setOperationOwner } from '@open-mercato/ui/backend/operations/store'

const readApiResultOrThrowMock = jest.fn()
const scopedDeleteHeaderCalls: Array<Record<string, string>> = []
const crudFormPropsCapture: { current: Record<string, unknown> | null } = { current: null }
const personDetailTabsPropsCapture: {
  current: {
    activeTab?: string
    injectedTabs?: Array<{ id: string; label: string; priority?: number }>
    hiddenTabIds?: string[]
    sectionAction?: SectionAction | null
  } | null
} = { current: null }
let mockGrantedFeatures: string[] = []
let activeTabParam: string | null = 'changelog'
let injectedTabWidgets: Array<Record<string, unknown>> = []
let taskActionChange: ((action: SectionAction | null) => void) | undefined
let contactPointParentChange: ((change: ContactPointParentChange) => Promise<void>) | undefined
let mockIsMobile = false
const crudFormLifecycle = { mounts: 0, unmounts: 0 }

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => ({ get: (key: string) => (key === 'tab' ? activeTabParam : null) }),
  usePathname: () => '/backend/customers/people-v2/test',
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures: mockGrantedFeatures } }),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  AttachmentsSection: () => <div>attachments</div>,
  ErrorMessage: ({ label }: { label: string }) => <div data-testid="error-message">{label}</div>,
  LoadingMessage: ({ label }: { label: string }) => <div>{label}</div>,
  RecordNotFoundState: ({ label }: { label: string }) => <div data-testid="record-not-found">{label}</div>,
}))

jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props}>{children}</button>,
}))

jest.mock('@open-mercato/ui/hooks/useIsMobile', () => ({
  useIsMobile: () => mockIsMobile,
}))

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: Record<string, unknown>) => {
    crudFormPropsCapture.current = props
    React.useEffect(() => {
      crudFormLifecycle.mounts += 1
      return () => { crudFormLifecycle.unmounts += 1 }
    }, [])
    return <div>form</div>
  },
}))

jest.mock('@open-mercato/ui/backend/crud/CollapsibleZoneLayout', () => ({
  CollapsibleZoneLayout: ({ zone1, zone2 }: { zone1: React.ReactNode; zone2: React.ReactNode }) => (
    <div>{zone1}{zone2}</div>
  ),
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  updateCrud: jest.fn(),
  deleteCrud: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCallOrThrow: jest.fn(),
  readApiResultOrThrow: (...args: unknown[]) => readApiResultOrThrowMock(...args),
  withScopedApiRequestHeaders: <T,>(headers: Record<string, string>, run: () => Promise<T>) => {
    scopedDeleteHeaderCalls.push(headers)
    return run()
  },
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn(async () => true), ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({
  createCrudFormError: jest.fn(),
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
  ...jest.requireActual('@open-mercato/shared/lib/i18n/translate'),
  createTranslatorWithFallback: () => (_key: string, fallback?: string) => fallback ?? '',
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeDetail: () => ({ organizationId: 'org-1' }),
}))

jest.mock('#generated/entities.ids.generated', () => ({
  E: { customers: { customer_entity: 'e1', customer_person_profile: 'e2' } },
}))

jest.mock('../../../../../components/formConfig', () => ({
  createPersonEditSchema: () => ({}),
  createPersonEditFields: () => [],
  createPersonPersonalDataGroups: () => [{ id: 'personalData' }, { id: 'roles' }],
  mapPersonOverviewToFormValues: () => ({}),
  buildPersonEditPayload: () => ({}),
}))

jest.mock('../../../../../components/detail/PersonDetailHeader', () => ({
  PersonDetailHeader: () => <div>header</div>,
}))

const emailThreadsTabPropsCapture: { current: Record<string, unknown> | null } = { current: null }

jest.mock('../../../../../components/detail/PersonEmailThreadsTab', () => ({
  PersonEmailThreadsTab: (props: Record<string, unknown>) => {
    emailThreadsTabPropsCapture.current = props
    return <div>emails</div>
  },
}))

jest.mock('../../../../../components/detail/PersonDetailTabs', () => ({
  PERSON_DETAIL_TAB_IDS: jest.requireActual<typeof import('../../../../../components/detail/PersonDetailTabs')>('../../../../../components/detail/PersonDetailTabs').PERSON_DETAIL_TAB_IDS,
  resolveLegacyTab: (tab?: string | null) => {
    if (tab === 'activities' || tab === 'emails' || tab === 'companies' || tab === 'tasks' || tab === 'deals' || tab === 'files' || tab === 'changelog' || tab === 'addresses' || tab === 'contact-points') {
      return tab
    }
    return 'activities'
  },
  PersonDetailTabs: ({
    activeTab,
    children,
    injectedTabs,
    hiddenTabIds,
    sectionAction,
  }: {
    activeTab?: string
    children: React.ReactNode
    injectedTabs?: Array<{ id: string; label: string; priority?: number }>
    hiddenTabIds?: string[]
    sectionAction?: SectionAction | null
  }) => {
    personDetailTabsPropsCapture.current = { activeTab, injectedTabs, hiddenTabIds, sectionAction }
    return <div>{children}</div>
  },
}))

jest.mock('../../../../../components/detail/ContactPointsSection', () => ({
  ContactPointsSection: ({ onParentVersionChanged, canManage }: { canManage: boolean; onParentVersionChanged: (change: ContactPointParentChange) => Promise<void> }) => {
    contactPointParentChange = onParentVersionChanged
    return <div data-can-manage={canManage}>contact-points</div>
  },
}))

jest.mock('../../../../../components/detail/AddressesSection', () => ({
  AddressesSection: () => <div>addresses-section</div>,
}))

jest.mock('../../../../../components/detail/ActivitiesSection', () => ({
  ActivitiesSection: () => <div>activities</div>,
}))

jest.mock('../../../../../components/detail/DealsSection', () => ({
  DealsSection: () => <div>deals</div>,
}))

jest.mock('../../../../../components/detail/TasksSection', () => ({
  TasksSection: ({
    readOnly,
    onActionChange,
  }: {
    readOnly?: boolean
    onActionChange?: (action: SectionAction | null) => void
  }) => {
    taskActionChange = onActionChange
    return <div data-read-only={readOnly}>tasks</div>
  },
}))

jest.mock('../../../../../components/detail/hooks/useCanManageInteractions', () => ({
  useCanManageInteractions: () => true,
}))

jest.mock('../../../../../components/detail/InlineActivityComposer', () => ({
  InlineActivityComposer: () => <div>composer</div>,
}))

jest.mock('../../../../../components/detail/PlannedActivitiesSection', () => ({
  PlannedActivitiesSection: () => <div>planned</div>,
}))

jest.mock('../../../../../components/detail/ScheduleActivityDialog', () => ({
  ScheduleActivityDialog: () => null,
}))

jest.mock('../../../../../components/detail/PersonCompaniesSection', () => ({
  PersonCompaniesSection: () => <div>companies</div>,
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

describe('PersonDetailV2Page', () => {
  beforeEach(() => {
    act(() => {
      clearAllOperations()
    })
    activeTabParam = 'changelog'
    mockIsMobile = false
    crudFormLifecycle.mounts = 0
    crudFormLifecycle.unmounts = 0
    mockGrantedFeatures = ['customers.*', 'audit_logs.view_self']
    injectedTabWidgets = []
    taskActionChange = undefined
    personDetailTabsPropsCapture.current = null
    emailThreadsTabPropsCapture.current = null
    readApiResultOrThrowMock.mockReset()
    readApiResultOrThrowMock.mockResolvedValue({
      person: {
        id: 'person-123',
        displayName: 'Jane Doe',
      },
      profile: null,
      customFields: {},
      tags: [],
      todos: [],
      deals: [],
      interactions: [],
      activities: [],
      companies: [],
      interactionMode: 'legacy',
    })
  })

  it.each<[string, ContactPointParentChange]>([
    ['promotion', { source: 'write', entityUpdatedAt: '2026-12-08T00:00:01.000Z', projectionChanged: ['email'] }],
    ['own reconciliation', {
      source: 'reconcile', previousEntityUpdatedAt: '2026-12-08T00:00:00.000Z', entityUpdatedAt: '2026-12-08T00:00:01.000Z',
      projection: { email: 'old@example.org', phone: null },
    }],
  ])('reports a failed contact-point reload and still applies the dirty draft decision after a %s', async (scenario, change) => {
    activeTabParam = 'contact-points'
    contactPointParentChange = undefined
    crudFormPropsCapture.current = null
    const flashMock = jest.requireMock('@open-mercato/ui/backend/FlashMessages').flash as jest.Mock
    flashMock.mockClear()
    readApiResultOrThrowMock.mockResolvedValueOnce({
      person: { id: 'person-123', displayName: 'Jane Doe', updatedAt: '2026-12-08T00:00:00.000Z', primaryEmail: 'old@example.org' },
      profile: null, customFields: {}, tags: [], todos: [], deals: [], interactions: [], activities: [], companies: [], interactionMode: 'legacy',
    })
    renderWithProviders(<PersonDetailV2Page params={{ id: 'person-123' }} />)
    await waitFor(() => expect(contactPointParentChange).toBeDefined())
    await waitFor(() => expect(crudFormPropsCapture.current?.onDirtyChange).toBeDefined())
    const reload = Promise.withResolvers<never>()
    readApiResultOrThrowMock.mockReturnValueOnce(reload.promise)
    let pending!: Promise<void>
    act(() => {
      pending = contactPointParentChange!(change)
    })
    act(() => {
      (crudFormPropsCapture.current?.onDirtyChange as (dirty: boolean) => void)(true)
    })
    await act(async () => {
      reload.reject(new Error('Reload failed'))
      await pending
    })
    expect(flashMock).toHaveBeenCalledWith('Reload failed', 'error')
    if (scenario === 'promotion') {
      expect(screen.getByText('customers.contactPoints.projectionChanged')).toBeInTheDocument()
      expect(crudFormPropsCapture.current?.optimisticLockUpdatedAt).toBe('2026-12-08T00:00:00.000Z')
    } else {
      expect(screen.queryByText('customers.contactPoints.projectionChanged')).toBeNull()
      expect(crudFormPropsCapture.current?.optimisticLockUpdatedAt).toBe('2026-12-08T00:00:01.000Z')
    }
  })

  it('keeps one person form mounted and hidden while the mobile activity zone is shown', async () => {
    mockIsMobile = true
    renderWithProviders(<PersonDetailV2Page params={{ id: 'person-123' }} />)
    await waitFor(() => expect(screen.getByText('form')).toBeVisible())
    expect(screen.queryByText('changelog')).toBeNull()
    fireEvent.keyDown(screen.getByRole('tablist'), { key: 'ArrowRight' })
    await waitFor(() => expect(screen.getByText('changelog')).toBeInTheDocument())
    expect(screen.getAllByText('form')).toHaveLength(1)
    expect(screen.getByText('form')).not.toBeVisible()
    fireEvent.keyDown(screen.getByRole('tablist'), { key: 'ArrowLeft' })
    await waitFor(() => expect(screen.getByText('form')).toBeVisible())
    expect(screen.queryByText('changelog')).toBeNull()
    expect(crudFormLifecycle).toEqual({ mounts: 1, unmounts: 0 })
  })

  it('renders the shared changelog tab on the person v2 page', async () => {
    renderWithProviders(<PersonDetailV2Page params={{ id: 'person-123' }} />)

    await waitFor(() => {
      expect(screen.getByText('changelog')).toBeInTheDocument()
    })
  })

  it('passes injected tab priority through to PersonDetailTabs', async () => {
    injectedTabWidgets = [{
      widgetId: 'crm.overview',
      placement: { kind: 'tab', groupId: 'crm.overview', priority: 1000 },
      module: { metadata: { title: 'Overview' }, Widget: () => <div>overview</div> },
    }]

    renderWithProviders(<PersonDetailV2Page params={{ id: 'person-123' }} />)

    await waitFor(() => {
      expect(personDetailTabsPropsCapture.current?.injectedTabs).toEqual([
        { id: 'crm.overview', label: 'Overview', priority: 1000 },
      ])
    })
  })

  it('sends the optimistic-lock header on person delete (PR #2055 QA)', async () => {
    crudFormPropsCapture.current = null
    scopedDeleteHeaderCalls.length = 0
    const deleteCrudMock = jest.requireMock('@open-mercato/ui/backend/utils/crud').deleteCrud as jest.Mock
    deleteCrudMock.mockReset().mockResolvedValue({ ok: true })
    readApiResultOrThrowMock.mockResolvedValue({
      person: {
        id: 'person-789',
        displayName: 'Delete Me',
        updatedAt: '2026-05-28T09:45:00.000Z',
      },
      profile: null,
      customFields: {},
      tags: [],
      todos: [],
      deals: [],
      interactions: [],
      activities: [],
      companies: [],
      interactionMode: 'legacy',
    })

    renderWithProviders(<PersonDetailV2Page params={{ id: 'person-789' }} />)

    await waitFor(() => {
      expect(crudFormPropsCapture.current).not.toBeNull()
    })

    const onDelete = crudFormPropsCapture.current?.onDelete as (() => Promise<void>) | undefined
    expect(typeof onDelete).toBe('function')
    await onDelete!()

    expect(deleteCrudMock).toHaveBeenCalledTimes(1)
    expect(scopedDeleteHeaderCalls).toContainEqual({
      [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-05-28T09:45:00.000Z',
    })
  })

  it('renders the deal-style activity layout scoped to the person (#7494)', async () => {
    activeTabParam = 'activities'
    renderWithProviders(<PersonDetailV2Page params={{ id: 'person-123' }} />)

    await waitFor(() => expect(screen.getByText('composer')).toBeInTheDocument())
    expect(crudFormPropsCapture.current?.groups).toContainEqual({ id: 'roles' })
    const composer = screen.getByText('composer')
    const planned = screen.getByText('planned')
    const timeline = screen.getByText('activities')
    expect(composer.compareDocumentPosition(planned) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(planned.compareDocumentPosition(timeline) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    await waitFor(() => {
      expect(readApiResultOrThrowMock).toHaveBeenCalledWith(
        expect.stringContaining('/api/customers/interactions?entityId=person-123&excludeStatus='),
      )
    })
    expect(readApiResultOrThrowMock).not.toHaveBeenCalledWith(expect.stringContaining('dealId='))
  })

  describe('interaction undo', () => {
    const personReads = () => readApiResultOrThrowMock.mock.calls
      .filter(([url]) => url === '/api/customers/people/person-123').length

    it('reloads the person when an activity is undone while the activity tab is closed', async () => {
      renderWithProviders(<PersonDetailV2Page params={{ id: 'person-123' }} />)
      await waitFor(() => expect(screen.getByText('changelog')).toBeInTheDocument())
      const readsBeforeUndo = personReads()
      undoInteractionOperation('undo-person-closed-tab')
      await waitFor(() => expect(personReads()).toBe(readsBeforeUndo + 1))
    })

    it('leaves the undo refresh to the mounted activity tab', async () => {
      activeTabParam = 'activities'
      renderWithProviders(<PersonDetailV2Page params={{ id: 'person-123' }} />)
      await waitFor(() => expect(screen.getByText('activities')).toBeInTheDocument())
      const readsBeforeUndo = personReads()
      undoInteractionOperation('undo-person-open-tab')
      await act(async () => { await Promise.resolve() })
      expect(personReads()).toBe(readsBeforeUndo)
    })
  })

  it('does not prefetch or display activities without interaction view access', async () => {
    activeTabParam = 'activities'
    mockGrantedFeatures = ['customers.people.view']
    renderWithProviders(<PersonDetailV2Page params={{ id: 'person-123' }} />)

    await waitFor(() => expect(screen.getByText('form')).toBeInTheDocument())
    expect(readApiResultOrThrowMock).not.toHaveBeenCalledWith(
      expect.stringContaining('/api/customers/interactions'),
    )
    expect(personDetailTabsPropsCapture.current?.hiddenTabIds).toContain('activities')
    expect(screen.queryByText('activities')).not.toBeInTheDocument()
    expect(crudFormPropsCapture.current?.groups).not.toContainEqual({ id: 'roles' })
  })

  it.each([
    ['emails', 'emails'],
    ['companies', 'companies'],
    ['deals', 'deals'],
    ['addresses', 'addresses-section'],
    ['tasks', 'tasks'],
    ['files', 'attachments'],
    ['changelog', 'changelog'],
  ])('hides restricted %s tab without rendering emails for a people-only viewer (#13962)', async (tab, content) => {
    activeTabParam = tab
    mockGrantedFeatures = ['customers.people.view']
    renderWithProviders(<PersonDetailV2Page params={{ id: 'person-123' }} />)

    await waitFor(() => expect(screen.getByText('form')).toBeInTheDocument())
    expect(screen.queryByText(content)).not.toBeInTheDocument()
    expect(screen.queryByText('emails')).not.toBeInTheDocument()
    expect(personDetailTabsPropsCapture.current?.activeTab).toBe('contact-points')
    expect(await screen.findByText('contact-points')).toHaveAttribute('data-can-manage', 'false')
    expect(personDetailTabsPropsCapture.current?.hiddenTabIds).toContain(tab)
    expect(personDetailTabsPropsCapture.current?.hiddenTabIds).toContain('emails')
    expect(crudFormPropsCapture.current).toMatchObject({
      readOnly: true,
      readOnlyDisplay: 'fields',
      customFieldsManageMode: 'hidden',
    })
  })

  it('passes canViewThreads=false when a user can compose email without customers.interactions.view (#13962)', async () => {
    activeTabParam = 'emails'
    mockGrantedFeatures = ['customers.people.view', 'customers.email.compose']
    renderWithProviders(<PersonDetailV2Page params={{ id: 'person-123' }} />)

    expect(await screen.findByText('emails')).toBeInTheDocument()
    expect(personDetailTabsPropsCapture.current?.hiddenTabIds).not.toContain('emails')
    expect(emailThreadsTabPropsCapture.current).toMatchObject({
      canViewThreads: false,
      canCompose: true,
    })
  })

  it('passes canViewThreads=true when customers.interactions.view is granted (#13962)', async () => {
    activeTabParam = 'emails'
    mockGrantedFeatures = ['customers.people.view', 'customers.interactions.view']
    renderWithProviders(<PersonDetailV2Page params={{ id: 'person-123' }} />)

    expect(await screen.findByText('emails')).toBeInTheDocument()
    expect(emailThreadsTabPropsCapture.current).toMatchObject({
      canViewThreads: true,
    })
  })

  it('falls back to the first visible tab when the deep-linked tab is restricted (#13962)', async () => {
    activeTabParam = 'files'
    mockGrantedFeatures = ['customers.people.view', 'customers.companies.view']
    renderWithProviders(<PersonDetailV2Page params={{ id: 'person-123' }} />)

    expect(await screen.findByText('companies')).toBeInTheDocument()
    expect(personDetailTabsPropsCapture.current?.activeTab).toBe('companies')
    expect(personDetailTabsPropsCapture.current?.hiddenTabIds).toContain('emails')
    expect(personDetailTabsPropsCapture.current?.hiddenTabIds).toContain('files')
  })

  it('sends no interactions request while a non-activity tab is open (#7494)', async () => {
    activeTabParam = 'addresses'
    renderWithProviders(<PersonDetailV2Page params={{ id: 'person-123' }} />)

    await waitFor(() => expect(screen.getByText('addresses-section')).toBeInTheDocument())
    expect(readApiResultOrThrowMock).not.toHaveBeenCalledWith(
      expect.stringContaining('/api/customers/interactions'),
    )
  })

  it.each([
    ['customers.interactions.view', true],
    ['customers.interactions.manage', false],
    ['customers.*', false],
    ['*', false],
  ] as const)('sets task write access for %s', async (feature, readOnly) => {
    activeTabParam = 'tasks'
    mockGrantedFeatures = ['customers.people.view', 'customers.interactions.view', feature]
    renderWithProviders(<PersonDetailV2Page params={{ id: 'person-123' }} />)

    expect(await screen.findByText('tasks')).toHaveAttribute('data-read-only', String(readOnly))
  })

  it('removes a previously registered task action when write access is lost', async () => {
    activeTabParam = 'tasks'
    const page = <PersonDetailV2Page params={{ id: 'person-123' }} />
    const { rerender } = renderWithProviders(page)
    await screen.findByText('tasks')
    const action = { label: 'Add task', onClick: jest.fn() }
    act(() => taskActionChange?.(action))
    expect(personDetailTabsPropsCapture.current?.sectionAction).toBe(action)

    mockGrantedFeatures = ['customers.people.view', 'customers.interactions.view']
    rerender(<PersonDetailV2Page params={{ id: 'person-123' }} />)

    expect(personDetailTabsPropsCapture.current?.sectionAction).toBeNull()
  })

  it('renders the AddressesSection when the addresses tab is active', async () => {
    activeTabParam = 'addresses'
    renderWithProviders(<PersonDetailV2Page params={{ id: 'person-123' }} />)

    await waitFor(() => expect(screen.getByText('addresses-section')).toBeInTheDocument())
  })

  it('shows the localized not-found state — not the raw server error text — when the id is malformed (400, #6158)', async () => {
    readApiResultOrThrowMock.mockReset()
    readApiResultOrThrowMock.mockRejectedValue(
      Object.assign(new Error('Invalid person id'), { status: 400 }),
    )

    renderWithProviders(<PersonDetailV2Page params={{ id: 'not-a-valid-uuid' }} />)

    await waitFor(() => {
      expect(screen.getByTestId('record-not-found')).toBeInTheDocument()
    })
    expect(screen.queryByText(/Invalid person id/i)).not.toBeInTheDocument()
    expect(screen.queryByTestId('error-message')).not.toBeInTheDocument()
  })
})
