/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { clearAllOperations, markUndoSuccess, pushOperation, setOperationOwner } from '@open-mercato/ui/backend/operations/store'
import DealDetailPage from '../page'
import { metadata } from '../page.meta'
import { DEFAULT_DEAL_STATUS_VOCABULARY } from '../../../../../lib/dealStatus'

const readApiResultOrThrowMock = jest.fn()
const useCustomerDictionaryMock = jest.fn()
const updateCrudMock = jest.fn()
const deleteCrudMock = jest.fn()
const replaceMock = jest.fn()
const pushMock = jest.fn()
const inlineActivityComposerMock = jest.fn(
  ({
    entityType,
    entityId,
  }: {
    entityType: string
    entityId: string
    onActivityCreated?: () => void
  }) => (
    <div data-testid="inline-activity-composer">
      {entityType}:{entityId}
    </div>
  ),
)
const activitiesSectionMock = jest.fn(
  (_props: { onDataRefresh?: () => void; refreshKey?: number }) => <div>activities</div>,
)
type PlannedActivitiesProps = React.ComponentProps<typeof import('../../../../../components/detail/PlannedActivitiesSection')['PlannedActivitiesSection']>
const plannedActivitiesSectionMock = jest.fn(
  ({ onSchedule }: PlannedActivitiesProps) => (
    <div data-testid="planned-activities-section">
      {onSchedule ? 'schedule-enabled' : 'schedule-disabled'}
      {onSchedule ? <button type="button" onClick={onSchedule}>Schedule planned</button> : null}
    </div>
  ),
)
type DealHeaderProps = React.ComponentProps<typeof import('../../../../../components/detail/DealDetailHeader')['DealDetailHeader']>
const dealHeaderMock = jest.fn(({ deal, secondaryActions }: DealHeaderProps) => <div>{deal.title}{secondaryActions}</div>)
const dealFormMock = jest.fn((_props: Record<string, unknown>) => <div>form</div>)
const customFieldDisplayMock = jest.fn(
  (_entityId: string, _options: { includeDictionaryEntries: boolean }) => ({ definitions: [], dictionaryMapsByKey: {} }),
)
const collapsibleZoneLayoutMock = jest.fn(
  ({ zone1, zone2 }: { zone1: React.ReactNode; zone2: React.ReactNode }) => (
    <div>
      <div data-testid="collapsible-zone-1">{zone1}</div>
      <div data-testid="collapsible-zone-2">{zone2}</div>
    </div>
  ),
)
const dealDetailTabsPropsCapture: {
  current: { injectedTabs?: Array<{ id: string; label: string; priority?: number }> } | null
} = { current: null }
let grantedFeatures: string[] = []
let activeTabParam: string | null = 'activities'
let detailRequestCount = 0
let injectedTabWidgets: Array<Record<string, unknown>> = []
const guardedMutationContextIds = new Set<string>()

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: replaceMock, push: pushMock }),
  useSearchParams: () => ({
    get: (key: string) => (key === 'tab' ? activeTabParam : null),
    toString: () => (activeTabParam ? `tab=${activeTabParam}` : ''),
  }),
  usePathname: () => '/backend/customers/deals/test',
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures }, isReady: true }),
}))

jest.mock('../../../../../components/detail/hooks/useCustomFieldDisplay', () => ({
  useCustomFieldDisplay: (entityId: string, options: { includeDictionaryEntries: boolean }) => customFieldDisplayMock(entityId, options),
}))

jest.mock('../../../../../components/detail/hooks/useCustomerDictionary', () => ({
  useCustomerDictionary: (...args: unknown[]) => useCustomerDictionaryMock(...args),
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
    readOnly,
  }: {
    entityId: string
    recordId: string | null
    title?: string
    description?: string
    readOnly?: boolean
  }) => (
    <div data-testid="attachments-section" data-read-only={readOnly}>
      {entityId}:{recordId}:{title}:{description}
    </div>
  ),
  ErrorMessage: ({ label }: { label: string }) => <div>{label}</div>,
  LoadingMessage: ({ label }: { label: string }) => <div>{label}</div>,
  NotesSection: ({ readOnly }: { readOnly?: boolean }) => <div data-testid="notes-section" data-read-only={readOnly}>notes</div>,
}))

jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props}>{children}</button>,
}))

jest.mock('@open-mercato/ui/backend/crud/CollapsibleZoneLayout', () => ({
  CollapsibleZoneLayout: (props: { zone1: React.ReactNode; zone2: React.ReactNode }) => collapsibleZoneLayoutMock(props),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  updateCrud: (...args: unknown[]) => updateCrudMock(...args),
  deleteCrud: (...args: unknown[]) => deleteCrudMock(...args),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCallOrThrow: jest.fn(),
  readApiResultOrThrow: (...args: unknown[]) => readApiResultOrThrowMock(...args),
  withScopedApiRequestHeaders: (_headers: Record<string, string>, run: () => Promise<unknown>) => run(),
}))

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  InjectionSpot: () => null,
  useInjectionWidgets: () => ({ widgets: injectedTabWidgets }),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: (options: { contextId: string }) => {
    guardedMutationContextIds.add(options.contextId)
    return {
      runMutation: async <T,>({ operation }: { operation: () => Promise<T> }) => operation(),
      retryLastMutation: async () => true,
    }
  },
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: jest.fn(async () => true),
    ConfirmDialogElement: null,
  }),
}))

jest.mock('@open-mercato/shared/lib/i18n/translate', () => ({
  createTranslatorWithFallback: () => (_key: string, fallback?: string) => fallback ?? '',
}))

jest.mock('#generated/entities.ids.generated', () => ({
  E: {
    customers: {
      customer_deal: 'customer_deal',
    },
  },
}), { virtual: true })

jest.mock('../../../../../components/detail/DealDetailHeader', () => ({
  DealDetailHeader: (props: DealHeaderProps) => dealHeaderMock(props),
}))

jest.mock('../../../../../components/detail/DealDetailTabs', () => ({
  DEAL_DETAIL_TAB_IDS: ['activities', 'people', 'companies', 'lines', 'notes', 'files', 'changelog'],
  resolveLegacyTab: (tab?: string | null, knownTabIds?: Iterable<string>) => {
    if (tab === 'activities' || tab === 'people' || tab === 'companies' || tab === 'lines' || tab === 'notes' || tab === 'files' || tab === 'changelog') {
      return tab
    }
    if (tab && knownTabIds && new Set(knownTabIds).has(tab)) return tab
    return 'activities'
  },
  DealDetailTabs: ({
    children,
    activeTab,
    injectedTabs = [],
    onTabChange,
  }: {
    children: React.ReactNode
    activeTab: string
    injectedTabs?: Array<{ id: string; label: string; priority?: number }>
    onTabChange: (tab: string) => void
  }) => {
    dealDetailTabsPropsCapture.current = { injectedTabs }
    return (
      <div>
        <div data-testid="active-tab">{activeTab}</div>
        <button type="button" onClick={() => onTabChange('activities')}>tab-activities</button>
        <button type="button" onClick={() => onTabChange('companies')}>tab-companies</button>
        <button type="button" onClick={() => onTabChange('files')}>tab-files</button>
        <button type="button" onClick={() => onTabChange('changelog')}>tab-changelog</button>
        {injectedTabs.map((tab) => (
          <button key={tab.id} type="button" onClick={() => onTabChange(tab.id)}>{`tab-${tab.id}`}</button>
        ))}
        {children}
      </div>
    )
  },
}))

jest.mock('../../../../../components/dealLines/DealLineItemsSection', () => ({
  __esModule: true,
  default: ({ canManage }: { canManage: boolean }) => <div data-testid="lines-section" data-can-manage={canManage} />,
}))

jest.mock('../../../../../components/detail/DealForm', () => ({
  DealForm: (props: Record<string, unknown>) => dealFormMock(props),
  useDealAssociationLookups: () => ({
    searchPeoplePage: jest.fn(async () => ({ items: [], totalPages: 1 })),
    fetchPeopleByIds: jest.fn(),
    searchCompaniesPage: jest.fn(async () => ({ items: [], totalPages: 1 })),
    fetchCompaniesByIds: jest.fn(),
  }),
}))

jest.mock('../../../../../components/detail/DealLinkedEntitiesTab', () => ({
  DealLinkedEntitiesTab: ({
    entityLabelPlural,
    onSaveSelection,
  }: {
    entityLabelPlural: string
    onSaveSelection: (next: string[]) => void
  }) => (
    <div>
      <div>{entityLabelPlural}</div>
      <button
        type="button"
        onClick={() => onSaveSelection(entityLabelPlural === 'People' ? ['person-2'] : ['company-2'])}
      >
        {entityLabelPlural === 'People' ? 'manage-people-links' : 'manage-company-links'}
      </button>
    </div>
  ),
}))

jest.mock('../../../../../components/detail/DealPeopleSection', () => ({
  DealPeopleSection: ({
    selectedIds,
    onSaveSelection,
  }: {
    selectedIds: string[]
    onSaveSelection: (next: string[]) => void
  }) => (
    <div>
      <div>People</div>
      <button type="button" onClick={() => onSaveSelection(['person-2'])}>
        manage-people-links
      </button>
      <button
        type="button"
        onClick={() => onSaveSelection(selectedIds.filter((id) => id !== 'person-1'))}
      >
        unlink-person-1
      </button>
    </div>
  ),
}))

jest.mock('../../../../../components/detail/PipelineStepper', () => ({
  PipelineStepper: () => <div>pipeline</div>,
}))

jest.mock('../../../../../components/detail/DealClosureActionBar', () => ({
  DealClosureActionBar: ({
    closureOutcome,
    onWon,
    onLost,
  }: {
    closureOutcome: string | null
    onWon: () => void
    onLost: () => void
  }) => (
    closureOutcome ? null : (
      <div>
        <button type="button" onClick={onWon}>Won</button>
        <button type="button" onClick={onLost}>Lost</button>
      </div>
    )
  ),
}))

jest.mock('../../../../../components/detail/ConfirmDealLostDialog', () => ({
  ConfirmDealLostDialog: ({ open }: { open: boolean }) => (open ? <div>lost-dialog</div> : null),
}))

jest.mock('../../../../../components/detail/DealWonPopup', () => ({
  DealWonPopup: ({ open, stats }: { open: boolean; stats: { pipelineName?: string | null } | null }) => (
    open ? <div>won-popup:{stats?.pipelineName ?? 'none'}</div> : null
  ),
}))

jest.mock('../../../../../components/detail/DealLostSummaryDialog', () => ({
  DealLostSummaryDialog: ({ open }: { open: boolean }) => (open ? <div>lost-popup</div> : null),
}))

jest.mock('../../../../../components/detail/ActivitiesSection', () => ({
  ActivitiesSection: (props: { onDataRefresh?: () => void; refreshKey?: number }) => activitiesSectionMock(props),
}))

jest.mock('../../../../../components/detail/InlineActivityComposer', () => ({
  InlineActivityComposer: (props: {
    entityType: string
    entityId: string
  }) => inlineActivityComposerMock(props),
}))

jest.mock('../../../../../components/detail/PlannedActivitiesSection', () => ({
  PlannedActivitiesSection: (props: PlannedActivitiesProps) => plannedActivitiesSectionMock(props),
}))

jest.mock('../../../../../components/detail/ScheduleActivityDialog', () => ({
  ScheduleActivityDialog: ({
    entityType,
    entityId,
    open,
    editData,
  }: {
    entityType: string
    entityId: string
    open: boolean
    editData: { id: string } | null
  }) => (
    <div data-testid="schedule-activity-dialog" data-open={open} data-preset={editData ? 'preset' : 'default'}>
      {entityType}:{entityId}
    </div>
  ),
}))

jest.mock('../../../../../components/detail/ChangelogTab', () => ({
  ChangelogTab: () => <div>changelog</div>,
}))

jest.mock('../../../../../components/detail/notesAdapter', () => ({
  createCustomerNotesAdapter: () => ({}),
}))

jest.mock('../../../../../lib/markdownPreference', () => ({
  readMarkdownPreferenceCookie: jest.fn(),
  writeMarkdownPreferenceCookie: jest.fn(),
}))

jest.mock('../../../../../lib/dictionaries', () => ({
  ICON_SUGGESTIONS: [],
}))

jest.mock('@open-mercato/core/modules/dictionaries/components/dictionaryAppearance', () => ({
  renderDictionaryColor: jest.fn(),
  renderDictionaryIcon: jest.fn(),
}))

function createDealPayload(closureOutcome: 'won' | 'lost' | null = null) {
  return {
    deal: {
      id: 'deal-1',
      title: 'Expansion renewal',
      description: 'The renewal includes an expanded rollout.',
      status: 'qualified',
      pipelineStage: 'Discovery',
      pipelineId: 'pipeline-1',
      pipelineStageId: 'stage-1',
      valueAmount: '12000',
      valueCurrency: 'USD',
      probability: 65,
      expectedCloseAt: null,
      ownerUserId: 'owner-1',
      source: 'Referral',
      closureOutcome,
      lossReasonId: null,
      lossNotes: closureOutcome === 'lost' ? 'Budget freeze' : null,
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      createdAt: '2026-04-10T08:00:00.000Z',
      updatedAt: '2026-04-14T16:30:00.000Z',
    },
    people: [
      {
        id: 'person-1',
        label: 'Ada Lovelace',
        subtitle: 'VP Partnerships',
        kind: 'person' as const,
      },
    ],
    companies: [
      {
        id: 'company-1',
        label: 'Brightside Solar',
        subtitle: 'brightside.example',
        kind: 'company' as const,
      },
    ],
    linkedPersonIds: ['person-1'],
    linkedCompanyIds: ['company-1'],
    counts: {
      people: 1,
      companies: 1,
    },
    customFields: { contract_tier: 'Enterprise tier' },
    viewer: {
      userId: 'user-1',
      name: 'Viewer User',
      email: 'viewer@example.com',
    },
    pipelineStages: [
      { id: 'stage-1', label: 'Discovery', order: 1, color: '#2563eb', icon: 'search' },
    ],
    pipelineName: 'Enterprise pipeline',
    pipelineStageProbabilitiesEnabled: true,
    stageTransitions: [
      {
        stageId: 'stage-1',
        stageLabel: 'Discovery',
        stageOrder: 1,
        transitionedAt: '2026-04-11T09:00:00.000Z',
      },
    ],
    owner: {
      id: 'owner-1',
      name: 'Owner User',
      email: 'owner@example.com',
    },
  }
}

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

describe('DealDetailPage', () => {
  beforeEach(() => {
    act(() => {
      clearAllOperations()
    })
    grantedFeatures = ['customers.deals.view', 'customers.deals.manage', 'customers.interactions.view', 'customers.interactions.manage']
    activeTabParam = 'activities'
    detailRequestCount = 0
    injectedTabWidgets = []
    dealDetailTabsPropsCapture.current = null
    readApiResultOrThrowMock.mockReset()
    useCustomerDictionaryMock.mockReset().mockReturnValue({ isSuccess: false })
    updateCrudMock.mockReset()
    deleteCrudMock.mockReset()
    replaceMock.mockReset()
    replaceMock.mockImplementation((url: string) => {
      const query = url.split('?')[1] ?? ''
      activeTabParam = new URLSearchParams(query).get('tab')
    })
    pushMock.mockReset()
    inlineActivityComposerMock.mockClear()
    activitiesSectionMock.mockClear()
    plannedActivitiesSectionMock.mockClear()
    dealHeaderMock.mockClear()
    jest.mocked(flash).mockClear()
    jest.mocked(apiCallOrThrow).mockClear()
    dealFormMock.mockClear()
    customFieldDisplayMock.mockClear()
    collapsibleZoneLayoutMock.mockClear()
    guardedMutationContextIds.clear()

    updateCrudMock.mockResolvedValue(undefined)
    deleteCrudMock.mockResolvedValue(undefined)
    readApiResultOrThrowMock.mockImplementation(async (url: string) => {
      if (url === '/api/customers/settings/deal-status-vocabulary') {
        return { vocabulary: DEFAULT_DEAL_STATUS_VOCABULARY, source: 'default', updatedAt: null }
      }
      if (url.startsWith('/api/customers/deals/deal-1/stats')) {
        return {
          dealValue: 12000,
          dealCurrency: 'USD',
          closureOutcome: 'won',
          closedAt: '2026-04-14T16:30:00.000Z',
          pipelineName: 'Enterprise pipeline',
          dealsClosedThisPeriod: 4,
          salesCycleDays: 13,
          dealRankInQuarter: 3,
          lossReason: null,
        }
      }
      if (url.startsWith('/api/customers/deals/deal-123')) {
        detailRequestCount += 1
        return createDealPayload(detailRequestCount > 1 ? 'won' : null)
      }
      if (url.startsWith('/api/customers/people?ids=person-2')) {
        return {
          items: [
            {
              id: 'person-2',
              displayName: 'Grace Hopper',
              primaryEmail: 'grace@example.com',
              personProfile: { jobTitle: 'Procurement lead' },
            },
          ],
        }
      }
      if (url.startsWith('/api/customers/companies?ids=company-2')) {
        return {
          items: [
            {
              id: 'company-2',
              displayName: 'Sunrise Energy',
              companyProfile: { domain: 'sunrise.example' },
            },
          ],
        }
      }
      if (url.startsWith('/api/customers/interactions')) {
        return { items: [] }
      }
      throw new Error(`Unexpected URL: ${url}`)
    })
  })

  it.each([
    { status: 'success', token: 'renewal', expected: 'Contract extension' },
    { status: 'success', token: 'Renewal', expected: 'Renewal' },
    { status: 'pending', token: 'renewal', expected: 'renewal' },
    { status: 'error', token: 'renewal', expected: 'renewal' },
  ])('renders the read-only deal type $token when its dictionary query is $status', async ({ status, token, expected }) => {
    grantedFeatures = ['customers.deals.view']
    const payload = createDealPayload()
    const readDefaultResponse = readApiResultOrThrowMock.getMockImplementation()
    readApiResultOrThrowMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/customers/deals/deal-123')) {
        return { ...payload, deal: { ...payload.deal, dealType: token } }
      }
      return readDefaultResponse?.(url)
    })
    useCustomerDictionaryMock.mockReturnValue({
      isSuccess: status === 'success',
      data: status === 'pending' ? undefined : { entries: [{ value: 'renewal', label: 'Contract extension' }] },
    })
    renderWithProviders(<DealDetailPage params={{ id: 'deal-123' }} />)

    expect(await screen.findByText(expected, { selector: 'dd' })).toBeVisible()
    expect(useCustomerDictionaryMock).toHaveBeenCalledWith('deal_types', expect.any(Number), 'org-1')
  })

  it('does not restore a late injected tab after the user has selected another tab (#4379)', async () => {
    activeTabParam = 'crm.custom-tab'
    const view = renderWithProviders(<DealDetailPage params={{ id: 'deal-123' }} />)

    await screen.findByText('Expansion renewal')
    fireEvent.click(screen.getByRole('button', { name: 'tab-companies' }))

    await waitFor(() => {
      expect(screen.getByTestId('active-tab')).toHaveTextContent('companies')
    })

    injectedTabWidgets = [{
      widgetId: 'crm.custom-tab',
      placement: { kind: 'tab', groupId: 'crm.custom-tab' },
      module: { metadata: { title: 'Custom' }, Widget: () => <div>custom</div> },
    }]
    view.rerender(<DealDetailPage params={{ id: 'deal-123' }} />)

    await waitFor(() => {
      expect(screen.getByTestId('active-tab')).toHaveTextContent('companies')
    })
  })

  it('opens the default schedule dialog from a planned-activity button click (#7478)', async () => {
    renderWithProviders(<DealDetailPage params={{ id: 'deal-123' }} />)

    const scheduleButton = await screen.findByRole('button', { name: 'Schedule planned' })
    expect(screen.getByTestId('schedule-activity-dialog')).toHaveAttribute('data-open', 'false')

    fireEvent.click(scheduleButton)

    await waitFor(() => {
      expect(screen.getByTestId('schedule-activity-dialog')).toHaveAttribute('data-open', 'true')
    })
    expect(screen.getByTestId('schedule-activity-dialog')).toHaveAttribute('data-preset', 'default')
  })

  it('keeps an injected tab active when it is selected from another built-in tab (#4379)', async () => {
    activeTabParam = 'people'
    injectedTabWidgets = [{
      widgetId: 'crm.custom-tab',
      placement: { kind: 'tab', groupId: 'crm.custom-tab' },
      module: { metadata: { title: 'Custom' }, Widget: () => <div>custom</div> },
    }]

    renderWithProviders(<DealDetailPage params={{ id: 'deal-123' }} />)

    await screen.findByText('Expansion renewal')
    fireEvent.click(screen.getByRole('button', { name: 'tab-crm.custom-tab' }))

    await waitFor(() => {
      expect(screen.getByTestId('active-tab')).toHaveTextContent('crm.custom-tab')
    })
    expect(replaceMock).toHaveBeenCalledWith(
      '/backend/customers/deals/deal-123?tab=crm.custom-tab',
      { scroll: false },
    )
  })

  it('passes injected tab priority through to DealDetailTabs', async () => {
    injectedTabWidgets = [{
      widgetId: 'crm.overview',
      placement: { kind: 'tab', groupId: 'crm.overview', priority: 1000 },
      module: { metadata: { title: 'Overview' }, Widget: () => <div>overview</div> },
    }]

    renderWithProviders(<DealDetailPage params={{ id: 'deal-123' }} />)

    await screen.findByText('Expansion renewal')
    expect(dealDetailTabsPropsCapture.current?.injectedTabs).toEqual([
      { id: 'crm.overview', label: 'Overview', priority: 1000 },
    ])
  })

  it('resolves a deep link to an injected tab once the widgets load (#4379)', async () => {
    activeTabParam = 'crm.custom-tab'
    const view = renderWithProviders(<DealDetailPage params={{ id: 'deal-123' }} />)

    await screen.findByText('Expansion renewal')
    expect(screen.getByTestId('active-tab')).toHaveTextContent('activities')

    injectedTabWidgets = [{
      widgetId: 'crm.custom-tab',
      placement: { kind: 'tab', groupId: 'crm.custom-tab' },
      module: { metadata: { title: 'Custom' }, Widget: () => <div>custom</div> },
    }]
    view.rerender(<DealDetailPage params={{ id: 'deal-123' }} />)

    await waitFor(() => {
      expect(screen.getByTestId('active-tab')).toHaveTextContent('crm.custom-tab')
    })
  })

  it('renders the attachments section on the files tab', async () => {
    activeTabParam = 'files'
    grantedFeatures.push('attachments.view', 'attachments.manage')

    renderWithProviders(<DealDetailPage params={{ id: 'deal-123' }} />)

    await waitFor(() => {
      expect(screen.getByTestId('attachments-section')).toHaveTextContent(
        'customer_deal:deal-1:Files:',
      )
    })
  })

  it('renders notes in read-only mode with notes view access', async () => {
    activeTabParam = 'notes'
    grantedFeatures = ['customers.deals.view', 'customers.activities.view']

    renderWithProviders(<DealDetailPage params={{ id: 'deal-123' }} />)

    expect(await screen.findByTestId('notes-section')).toHaveAttribute('data-read-only', 'true')
  })

  it('renders attachments in read-only mode with attachment view access', async () => {
    activeTabParam = 'files'
    grantedFeatures = ['customers.deals.view', 'attachments.view']

    renderWithProviders(<DealDetailPage params={{ id: 'deal-123' }} />)

    expect(await screen.findByTestId('attachments-section')).toHaveAttribute('data-read-only', 'true')
  })

  it.each([
    { name: 'editable to a manager', features: ['customers.deals.view', 'customers.deals.manage'], access: undefined, manage: 'true' },
    { name: 'read-only to a viewer', features: ['customers.deals.view'], access: undefined, manage: 'false' },
    { name: 'hidden when the deal value is masked', features: ['customers.deals.view'], access: 'masked', manage: null },
    { name: 'hidden when the deal value is hidden', features: ['customers.deals.view'], access: 'hidden', manage: null },
  ])('keeps deal lines $name', async ({ features, access, manage }) => {
    activeTabParam = 'lines'
    grantedFeatures = features
    const payload = createDealPayload()
    const readDefaultResponse = readApiResultOrThrowMock.getMockImplementation()
    readApiResultOrThrowMock.mockImplementation(async (url: string) => url.startsWith('/api/customers/deals/deal-123')
      ? { ...payload, deal: { ...payload.deal, ...(access ? { _access: { fields: { valueAmount: access } } } : {}) } }
      : readDefaultResponse?.(url))

    renderWithProviders(<DealDetailPage params={{ id: 'deal-123' }} />)

    if (manage) expect(await screen.findByTestId('lines-section')).toHaveAttribute('data-can-manage', manage)
    else {
      expect(await screen.findByText('The renewal includes an expanded rollout.')).toBeVisible()
      expect(screen.queryByTestId('lines-section')).not.toBeInTheDocument()
    }
  })

  it('does not mount attachments from a direct tab URL without attachment view access', async () => {
    activeTabParam = 'files'
    grantedFeatures = ['customers.deals.view']

    renderWithProviders(<DealDetailPage params={{ id: 'deal-123' }} />)

    expect(await screen.findByText('The renewal includes an expanded rollout.')).toBeVisible()
    expect(screen.queryByTestId('attachments-section')).not.toBeInTheDocument()
  })

  it('requires view access for the detail page', () => {
    expect(metadata.requireFeatures).toEqual(['customers.deals.view'])
  })

  it('shows a deal and its custom values without mounting edit controls for a viewer', async () => {
    grantedFeatures = ['customers.deals.view']

    renderWithProviders(<DealDetailPage params={{ id: 'deal-123' }} />)

    expect(await screen.findByText('The renewal includes an expanded rollout.')).toBeVisible()
    expect(screen.getByText('Enterprise tier')).toBeVisible()
    expect(customFieldDisplayMock).toHaveBeenCalledWith('customer_deal', { includeDictionaryEntries: false })
    expect(screen.queryByRole('button', { name: 'Won' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Lost' })).not.toBeInTheDocument()
    expect(dealFormMock).not.toHaveBeenCalled()
    expect(collapsibleZoneLayoutMock).not.toHaveBeenCalled()
    const requestedUrls = readApiResultOrThrowMock.mock.calls.map(([url]) => url)
    expect(requestedUrls).not.toEqual(expect.arrayContaining([expect.stringMatching(/^\/api\/customers\/interactions/)]))
  })

  it('shows activity history without edit controls for a deal viewer with activity read access', async () => {
    grantedFeatures = ['customers.deals.view', 'customers.interactions.view']

    renderWithProviders(<DealDetailPage params={{ id: 'deal-123' }} />)

    expect(await screen.findByText('activities')).toBeVisible()
    expect(screen.getByTestId('planned-activities-section')).toHaveTextContent('schedule-disabled')
    expect(plannedActivitiesSectionMock.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({
      onComplete: undefined,
      onSchedule: undefined,
      onEdit: undefined,
      onCancel: undefined,
    }))
    expect(inlineActivityComposerMock).not.toHaveBeenCalled()
  })

  it.each([
    { role: 'viewer', canManage: false, canReopen: true, showsReopen: false },
    { role: 'manager without reopen access', canManage: true, canReopen: false, showsReopen: false },
    { role: 'manager with reopen access', canManage: true, canReopen: true, showsReopen: true },
  ])('shows the closed deal reopen action only with both permissions for a $role', async ({ canManage, canReopen, showsReopen }) => {
    grantedFeatures = canManage ? ['customers.deals.view', 'customers.deals.manage'] : ['customers.deals.view']
    const closedDeal = createDealPayload('won')
    const readDefaultResponse = readApiResultOrThrowMock.getMockImplementation()
    readApiResultOrThrowMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/customers/deals/deal-123')) {
        return {
          ...closedDeal,
          viewer: { ...closedDeal.viewer, canReopenDeal: canReopen },
        }
      }
      return readDefaultResponse?.(url)
    })

    renderWithProviders(<DealDetailPage params={{ id: 'deal-123' }} />)

    expect(await screen.findByText(closedDeal.deal.title)).toBeVisible()
    expect(screen.queryAllByRole('button', { name: 'Reopen deal' })).toHaveLength(showsReopen ? 1 : 0)
    expect(screen.queryByRole('button', { name: 'Won' })).not.toBeInTheDocument()
  })

  it('seeds the embedded deal form with loaded pipeline metadata', async () => {
    renderWithProviders(<DealDetailPage params={{ id: 'deal-123' }} />)

    await waitFor(() => {
      expect(dealFormMock).toHaveBeenCalled()
    })

    expect(dealFormMock).toHaveBeenLastCalledWith(expect.objectContaining({
      initialPipelineOptions: [
        { id: 'pipeline-1', name: 'Enterprise pipeline', isDefault: false, stageProbabilitiesEnabled: true },
      ],
      initialPipelineStageOptions: [
        { id: 'stage-1', label: 'Discovery', order: 1, color: '#2563eb', icon: 'search' },
      ],
    }))
  })

  it('gives the embedded deal form the page mutation context id, so header saves and the form share one record-lock state (#9379)', async () => {
    renderWithProviders(<DealDetailPage params={{ id: 'deal-123' }} />)

    await waitFor(() => {
      expect(dealFormMock).toHaveBeenCalled()
    })

    // The stage button, Won/Lost and delete run through the page's guarded mutation
    // context. The record_locks widget keeps its baseline per form id, so the form must
    // use that same id: with its own id it never hears about those saves and its next
    // save looks like someone else's edit ("Conflict detected").
    expect(guardedMutationContextIds).toContain('customer-deal:deal-1')
    expect(dealFormMock).toHaveBeenLastCalledWith(expect.objectContaining({
      formId: 'customer-deal:deal-1',
    }))
  })

  it('provides deal form sections to the collapsible sidebar rail (#5101)', async () => {
    renderWithProviders(<DealDetailPage params={{ id: 'deal-123' }} />)

    await waitFor(() => {
      expect(collapsibleZoneLayoutMock).toHaveBeenCalled()
    })

    expect(collapsibleZoneLayoutMock).toHaveBeenLastCalledWith(expect.objectContaining({
      pageType: 'deal-detail-v3',
      sections: [
        expect.objectContaining({ id: 'details' }),
        expect.objectContaining({ id: 'custom' }),
      ],
    }))
  })

  it('renders DealDetailTabs inside CollapsibleZoneLayout zone2 so tabs stay attached to tab content when stacked (#15151)', async () => {
    grantedFeatures = [...grantedFeatures, 'customers.companies.view']

    renderWithProviders(<DealDetailPage params={{ id: 'deal-123' }} />)

    await waitFor(() => {
      expect(screen.getByTestId('collapsible-zone-1')).toBeInTheDocument()
      expect(screen.getByTestId('collapsible-zone-2')).toBeInTheDocument()
    })

    const zone1 = screen.getByTestId('collapsible-zone-1')
    const zone2 = screen.getByTestId('collapsible-zone-2')

    // Form lives strictly in zone1; tab navigation and tab content live together in zone2.
    expect(within(zone1).getByText('form')).toBeInTheDocument()
    expect(within(zone1).queryByTestId('active-tab')).not.toBeInTheDocument()
    expect(within(zone2).queryByText('form')).not.toBeInTheDocument()
    expect(within(zone2).getByTestId('active-tab')).toHaveTextContent('activities')

    fireEvent.click(within(zone2).getByRole('button', { name: 'tab-companies' }))

    await waitFor(() => {
      expect(within(zone2).getByTestId('active-tab')).toHaveTextContent('companies')
      expect(within(zone2).getByText('Companies')).toBeInTheDocument()
    })
  })

  it('persists tab changes to the URL search params', async () => {
    renderWithProviders(<DealDetailPage params={{ id: 'deal-123' }} />)

    await waitFor(() => {
      expect(screen.getByTestId('active-tab')).toHaveTextContent('activities')
    })

    fireEvent.click(screen.getByRole('button', { name: 'tab-companies' }))

    await waitFor(() => {
      expect(replaceMock).toHaveBeenCalledWith('/backend/customers/deals/deal-123?tab=companies', { scroll: false })
    })
  })

  it('marks the deal as won and opens the won popup with fetched stats', async () => {
    renderWithProviders(<DealDetailPage params={{ id: 'deal-123' }} />)

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Won' })).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Won' }))

    await waitFor(() => {
      expect(updateCrudMock).toHaveBeenCalledWith('customers/deals', {
        id: 'deal-1',
        closureOutcome: 'won',
        status: 'win',
      })
    })

    await waitFor(() => {
      expect(screen.getByText('won-popup:Enterprise pipeline')).toBeInTheDocument()
    })
  })

  it('refreshes the deal after a people change so its lock token stays current', async () => {
    activeTabParam = 'people'
    grantedFeatures = [...grantedFeatures, 'customers.people.view']

    renderWithProviders(<DealDetailPage params={{ id: 'deal-123' }} />)

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'manage-people-links' })).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: 'manage-people-links' }))

    await waitFor(() => {
      expect(updateCrudMock).toHaveBeenCalledWith('customers/deals', {
        id: 'deal-1',
        personIds: ['person-2'],
      })
    })

    // The deal is re-read after the save: `updated_at` is the optimistic-lock token this
    // write sends, and the server now advances it whenever the links change. Without the
    // refresh the next save in this tab would 409 against the version it just superseded.
    // That reload also carries the refreshed people list, so no separate lookup is issued.
    await waitFor(() => {
      expect(detailRequestCount).toBe(2)
    })
    expect(readApiResultOrThrowMock).not.toHaveBeenCalledWith(
      '/api/customers/people?ids=person-2&pageSize=1',
    )
  })

  it('defaults the activity target to the primary linked person when one is flagged (#4376)', async () => {
    readApiResultOrThrowMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/customers/deals/deal-123')) {
        const payload = createDealPayload()
        payload.people = [
          {
            id: 'person-1',
            label: 'Ada Lovelace',
            subtitle: 'VP Partnerships',
            kind: 'person' as const,
          },
          {
            id: 'person-2',
            label: 'Grace Hopper',
            subtitle: 'Procurement lead',
            kind: 'person' as const,
            isPrimary: true,
          },
        ]
        payload.linkedPersonIds = ['person-1', 'person-2']
        payload.counts.people = 2
        return payload
      }
      if (url.startsWith('/api/customers/interactions')) {
        return { items: [] }
      }
      throw new Error(`Unexpected URL: ${url}`)
    })

    renderWithProviders(<DealDetailPage params={{ id: 'deal-123' }} />)

    const selector = await screen.findByLabelText('Choose customer record')

    await waitFor(() => {
      expect((selector as HTMLSelectElement).value).toBe('person-2')
    })
    await waitFor(() => {
      expect(screen.getByTestId('inline-activity-composer')).toHaveTextContent('person:person-2')
    })
  })

  it('falls back to the first linked record when no primary is flagged, and honors manual changes (#4376)', async () => {
    readApiResultOrThrowMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/customers/deals/deal-1/stats')) {
        return {
          dealValue: 12000,
          dealCurrency: 'USD',
          closureOutcome: 'won',
          closedAt: '2026-04-14T16:30:00.000Z',
          pipelineName: 'Enterprise pipeline',
          dealsClosedThisPeriod: 4,
          salesCycleDays: 13,
          dealRankInQuarter: 3,
          lossReason: null,
        }
      }
      if (url.startsWith('/api/customers/deals/deal-123')) {
        detailRequestCount += 1
        const payload = createDealPayload()
        payload.people = [
          {
            id: 'person-1',
            label: 'Ada Lovelace',
            subtitle: 'VP Partnerships',
            kind: 'person' as const,
          },
          {
            id: 'person-2',
            label: 'Grace Hopper',
            subtitle: 'Procurement lead',
            kind: 'person' as const,
          },
        ]
        payload.linkedPersonIds = ['person-1', 'person-2']
        payload.counts.people = 2
        return payload
      }
      if (url.startsWith('/api/customers/interactions')) {
        return { items: [] }
      }
      throw new Error(`Unexpected URL: ${url}`)
    })

    renderWithProviders(<DealDetailPage params={{ id: 'deal-123' }} />)

    const selector = await screen.findByLabelText('Choose customer record')

    await waitFor(() => {
      expect((selector as HTMLSelectElement).value).toBe('person-1')
    })
    await waitFor(() => {
      expect(screen.getByTestId('inline-activity-composer')).toHaveTextContent('person:person-1')
    })

    fireEvent.change(selector, { target: { value: 'company-1' } })

    await waitFor(() => {
      expect(screen.getByTestId('inline-activity-composer')).toHaveTextContent('company:company-1')
    })
    expect(screen.getByTestId('planned-activities-section')).toHaveTextContent('schedule-enabled')
    expect(plannedActivitiesSectionMock.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({
      onComplete: expect.any(Function),
      onSchedule: expect.any(Function),
      onEdit: expect.any(Function),
      onCancel: expect.any(Function),
    }))
  })

  it('refreshes only the header date after creation and keeps it out of the deal form', async () => {
    const readDefaultResponse = readApiResultOrThrowMock.getMockImplementation()
    const latestContact = '2026-04-15T12:00:00.000Z'
    readApiResultOrThrowMock.mockImplementation(async (url: string) => {
      const payload = await readDefaultResponse?.(url)
      if (!url.startsWith('/api/customers/deals/deal-123')) return payload
      return { ...payload, deal: { ...payload.deal, lastContactedAt: detailRequestCount === 1 ? null : latestContact } }
    })
    renderWithProviders(<DealDetailPage params={{ id: 'deal-123' }} />)
    await waitFor(() => expect(inlineActivityComposerMock).toHaveBeenCalled())
    const initialValues = dealFormMock.mock.calls.at(-1)?.[0].initialValues
    expect(initialValues).not.toHaveProperty('lastContactedAt')
    expect(dealHeaderMock.mock.calls.at(-1)?.[0].deal.lastContactedAt).toBeNull()
    await act(async () => { await inlineActivityComposerMock.mock.calls.at(-1)?.[0].onActivityCreated?.() })
    expect(detailRequestCount).toBe(2)
    expect(dealHeaderMock.mock.calls.at(-1)?.[0].deal.lastContactedAt).toBe(latestContact)
    expect(dealFormMock.mock.calls.at(-1)?.[0].initialValues).toStrictEqual(initialValues)
  })

  it('retries a failed read after completion without repeating the guarded write', async () => {
    const readDefaultResponse = readApiResultOrThrowMock.getMockImplementation()
    readApiResultOrThrowMock.mockImplementation(async (url: string) => {
      const payload = await readDefaultResponse?.(url)
      if (url.startsWith('/api/customers/deals/deal-123') && detailRequestCount === 2) throw new Error('offline')
      return payload
    })
    renderWithProviders(<DealDetailPage params={{ id: 'deal-123' }} />)
    await waitFor(() => expect(plannedActivitiesSectionMock).toHaveBeenCalled())
    await act(async () => { plannedActivitiesSectionMock.mock.calls.at(-1)?.[0].onComplete?.('interaction-1') })
    await waitFor(() => expect(dealHeaderMock.mock.calls.at(-1)?.[0].lastContactedUnavailable).toBe(true))
    expect(flash).toHaveBeenLastCalledWith('Could not refresh the last contacted date', 'error')
    expect(detailRequestCount).toBe(2)
    expect(apiCallOrThrow).toHaveBeenCalledTimes(1)
    await act(async () => { await dealHeaderMock.mock.calls.at(-1)?.[0].onRetry?.() })
    expect(dealHeaderMock.mock.calls.at(-1)?.[0].lastContactedUnavailable).toBe(false)
    expect(detailRequestCount).toBe(3)
    expect(apiCallOrThrow).toHaveBeenCalledTimes(1)
  })

  describe('interaction undo', () => {
    const latestContact = '2026-04-15T12:00:00.000Z'

    function serveLastContact(payloadOverride?: (payload: ReturnType<typeof createDealPayload>) => ReturnType<typeof createDealPayload>) {
      const readDefaultResponse = readApiResultOrThrowMock.getMockImplementation()
      readApiResultOrThrowMock.mockImplementation(async (url: string) => {
        const payload = await readDefaultResponse?.(url)
        if (!url.startsWith('/api/customers/deals/deal-123')) return payload
        const withContact = { ...payload, deal: { ...payload.deal, lastContactedAt: detailRequestCount === 1 ? latestContact : null } }
        return payloadOverride ? payloadOverride(withContact) : withContact
      })
    }

    it('refreshes the header date when an activity is undone while another tab is open', async () => {
      activeTabParam = 'people'
      serveLastContact()
      renderWithProviders(<DealDetailPage params={{ id: 'deal-123' }} />)
      await waitFor(() => expect(dealHeaderMock.mock.calls.at(-1)?.[0].deal.lastContactedAt).toBe(latestContact))
      expect(activitiesSectionMock).not.toHaveBeenCalled()
      undoInteractionOperation('undo-other-tab')
      await waitFor(() => expect(dealHeaderMock.mock.calls.at(-1)?.[0].deal.lastContactedAt).toBeNull())
      expect(detailRequestCount).toBe(2)
    })

    it('refreshes the header date when an activity is undone on a deal without a linked customer record', async () => {
      serveLastContact((payload) => ({
        ...payload, people: [], companies: [], linkedPersonIds: [], linkedCompanyIds: [], counts: { people: 0, companies: 0 },
      }))
      renderWithProviders(<DealDetailPage params={{ id: 'deal-123' }} />)
      await waitFor(() => expect(plannedActivitiesSectionMock).toHaveBeenCalled())
      expect(activitiesSectionMock).not.toHaveBeenCalled()
      const plannedReads = () => readApiResultOrThrowMock.mock.calls.filter(([url]) => String(url).startsWith('/api/customers/interactions')).length
      const plannedReadsBeforeUndo = plannedReads()
      undoInteractionOperation('undo-unlinked')
      await waitFor(() => expect(dealHeaderMock.mock.calls.at(-1)?.[0].deal.lastContactedAt).toBeNull())
      expect(detailRequestCount).toBe(2)
      expect(plannedReads()).toBe(plannedReadsBeforeUndo + 1)
    })

    it('leaves the undo refresh to the mounted activity history', async () => {
      serveLastContact()
      renderWithProviders(<DealDetailPage params={{ id: 'deal-123' }} />)
      await waitFor(() => expect(activitiesSectionMock).toHaveBeenCalled())
      const readsBeforeUndo = readApiResultOrThrowMock.mock.calls.length
      undoInteractionOperation('undo-history-mounted')
      await act(async () => { await Promise.resolve() })
      expect(detailRequestCount).toBe(1)
      expect(readApiResultOrThrowMock.mock.calls.length).toBe(readsBeforeUndo)
    })
  })

  it('refreshes the composer week strip with the timeline after an activity is deleted (#9487)', async () => {
    renderWithProviders(<DealDetailPage params={{ id: 'deal-123' }} />)

    await waitFor(() => expect(activitiesSectionMock).toHaveBeenCalled())
    await waitFor(() => expect(inlineActivityComposerMock).toHaveBeenCalled())
    const readComposerRefreshKey = () =>
      (inlineActivityComposerMock.mock.calls.at(-1)?.[0] as { refreshKey?: number } | undefined)?.refreshKey
    const refreshKeyBeforeDelete = readComposerRefreshKey()
    expect(typeof refreshKeyBeforeDelete).toBe('number')

    await act(async () => {
      activitiesSectionMock.mock.calls.at(-1)?.[0].onDataRefresh?.()
    })

    await waitFor(() => expect(readComposerRefreshKey()).toBe((refreshKeyBeforeDelete ?? 0) + 1))
    expect(activitiesSectionMock.mock.calls.at(-1)?.[0].refreshKey).toBe(readComposerRefreshKey())
    expect(detailRequestCount).toBe(2)
  })
})
