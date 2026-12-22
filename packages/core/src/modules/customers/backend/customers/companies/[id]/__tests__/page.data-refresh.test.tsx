/**
 * @jest-environment jsdom
 */

// Regression coverage for issue #7205: marking an activity done on the legacy
// company page must refresh the company overview (e.g. the Next interaction
// tile) without a reload and without dropping the page back to its spinner.

import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import CompanyDetailPage from '../page'
import { clearAllOperations, markUndoSuccess, pushOperation, setOperationOwner } from '@open-mercato/ui/backend/operations/store'

const readApiResultOrThrowMock = jest.fn()
const reportErrorMock = jest.fn()
let disposeErrorReporter: (() => void) | undefined
let latestActivitiesRefresh: (() => void | Promise<void>) | undefined
type ActivitiesRunner = (
  operation: () => Promise<unknown>,
  mutationPayload?: Record<string, unknown>,
  onSuccess?: () => void | Promise<void>,
) => Promise<unknown>
let latestActivitiesRunner: ActivitiesRunner | undefined


jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ isReady: true, payload: { grantedFeatures: ['customers.*'] } }),
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => ({ get: () => null }),
  usePathname: () => '/backend/customers/companies/test',
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props}>{children}</button>,
}))

jest.mock('@open-mercato/ui/primitives/separator', () => ({
  Separator: () => null,
}))

jest.mock('@open-mercato/ui/primitives/spinner', () => ({
  Spinner: () => <div>spinner</div>,
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCallOrThrow: jest.fn(),
  readApiResultOrThrow: (...args: unknown[]) => readApiResultOrThrowMock(...args),
  withScopedApiRequestHeaders: (_headers: Record<string, string>, run: () => Promise<unknown>) => run(),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn(async () => true), ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  NotesSection: () => null,
  RecordNotFoundState: ({ label }: { label: string }) => <div data-testid="record-not-found">{label}</div>,
  ErrorMessage: ({ label }: { label: string }) => <div data-testid="error-message">{label}</div>,
  DetailFieldsSection: ({ fields }: { fields: Array<{ key: string; render?: () => React.ReactNode }> }) => (
    <div>
      {fields.filter((field) => field.key === 'relationshipHealth').map((field) => <div key={field.key}>{field.render?.()}</div>)}
    </div>
  ),
}))

jest.mock('../../../../../components/detail/RelationshipHealthLegacyAlert', () => ({
  RelationshipHealthLegacyAlert: ({ onChange }: { onChange: (next: string | null) => void }) => (
    <button type="button" data-testid="apply-legacy-health" onClick={() => onChange('healthy')}>apply</button>
  ),
}))

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  InjectionSpot: () => null,
  useInjectionWidgets: () => ({ widgets: [] }),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async <T,>({ operation, onSuccess }: {
      operation: () => Promise<T>
      onSuccess?: () => void | Promise<void>
    }) => {
      const result = await operation()
      await onSuccess?.()
      return result
    },
    retryLastMutation: async () => true,
  }),
}))

jest.mock('@open-mercato/ui/backend/messages', () => ({
  SendObjectMessageDialog: () => null,
}))

jest.mock('../../../../../components/detail/ActivitiesSection', () => ({
  ActivitiesSection: ({ onDataRefresh, runGuardedMutation }: {
    onDataRefresh?: () => void | Promise<void>
    runGuardedMutation?: ActivitiesRunner
  }) => {
    const [draft, setDraft] = React.useState('')
    latestActivitiesRefresh = onDataRefresh
    latestActivitiesRunner = runGuardedMutation
    return (
      <div>
        <input aria-label="Activity draft" value={draft} onChange={(event) => setDraft(event.target.value)} />
        <button type="button" data-testid="activities-refresh" onClick={() => { void onDataRefresh?.() }}>
          refresh
        </button>
      </div>
    )
  },
}))
jest.mock('../../../../../components/detail/TagsSection', () => ({ TagsSection: () => null }))
jest.mock('../../../../../components/detail/DealsSection', () => ({ DealsSection: () => null }))
jest.mock('../../../../../components/detail/AddressesSection', () => ({ AddressesSection: () => null }))
jest.mock('../../../../../components/detail/TasksSection', () => ({ TasksSection: () => null }))
jest.mock('../../../../../components/detail/CustomDataSection', () => ({ CustomDataSection: () => null }))
jest.mock('../../../../../components/detail/CompanyHighlights', () => ({
  CompanyHighlights: ({ company }: { company: { nextInteractionName?: string | null } }) => (
    <div data-testid="next-interaction">{company.nextInteractionName ?? ''}</div>
  ),
}))
jest.mock('../../../../../components/detail/CompanyPeopleSection', () => ({ CompanyPeopleSection: () => null }))
jest.mock('../../../../../components/detail/AnnualRevenueField', () => ({ AnnualRevenueField: () => null }))
jest.mock('../../../../../components/detail/DetailTabsLayout', () => ({
  DetailTabsLayout: ({
    tabs,
    onTabChange,
    sectionAction,
    children,
  }: {
    tabs: Array<{ id: string; label: string }>
    onTabChange: (id: string) => void
    sectionAction: { label: string } | null
    children: React.ReactNode
  }) => (
    <div>
      {tabs.map((tab) => (
        <button key={tab.id} type="button" data-testid={`tab-${tab.id}`} onClick={() => onTabChange(tab.id)}>
          {tab.label}
        </button>
      ))}
      {sectionAction ? <button type="button" data-testid="section-action">{sectionAction.label}</button> : null}
      {children}
    </div>
  ),
}))
jest.mock('../../../../../components/detail/InlineEditors', () => ({
  renderMultilineMarkdownDisplay: () => null,
  InlineDictionaryEditor: () => null,
}))

const companyId = '2408107d-0000-4000-8000-000000000001'

function overview(nextInteractionName: string, id: string = companyId) {
  return {
    company: { id, displayName: 'Harborview Analytics', nextInteractionName },
    profile: null,
    customFields: {},
    tags: [],
    addresses: [],
    comments: [],
    activities: [],
    deals: [],
    todos: [],
    people: [],
  }
}

function deferred<Value>() {
  let resolve!: (value: Value) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<Value>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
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

describe('CustomerCompanyDetailPage — refresh after activity changes (#7205)', () => {
  beforeEach(() => {
    act(() => {
      clearAllOperations()
    })
    readApiResultOrThrowMock.mockReset()
    reportErrorMock.mockReset()
    disposeErrorReporter = registerTelemetryErrorReporter((...args) => reportErrorMock(...args))
    latestActivitiesRefresh = undefined
  })

  afterEach(() => { disposeErrorReporter?.() })

  it.each(['success', 'failure'] as const)('preserves the mounted draft during a pending refresh and after %s', async (outcome) => {
    const refresh = deferred<ReturnType<typeof overview>>()
    readApiResultOrThrowMock
      .mockResolvedValueOnce(overview('Call A'))
      .mockReturnValueOnce(refresh.promise)
    renderWithProviders(<CompanyDetailPage params={{ id: companyId }} />)

    expect(await screen.findByTestId('next-interaction')).toHaveTextContent('Call A')
    fireEvent.click(screen.getByTestId('tab-activities'))
    const draft = await screen.findByRole('textbox', { name: 'Activity draft' })
    fireEvent.change(draft, { target: { value: 'Unsaved activity notes' } })
    draft.focus()
    let pendingRefresh: void | Promise<void>
    act(() => { pendingRefresh = latestActivitiesRefresh?.() })

    expect(readApiResultOrThrowMock).toHaveBeenCalledTimes(2)
    expect(readApiResultOrThrowMock.mock.calls[1][0]).toContain(`/api/customers/companies/${companyId}`)
    expect(screen.getByRole('textbox', { name: 'Activity draft' })).toBe(draft)
    expect(draft).toHaveValue('Unsaved activity notes')
    expect(draft).toHaveFocus()
    expect(screen.queryByText('spinner')).not.toBeInTheDocument()

    await act(async () => {
      if (outcome === 'success') refresh.resolve(overview('Call B'))
      else refresh.reject(Object.assign(new Error('Refresh failed'), { status: 500 }))
      await pendingRefresh
    })

    expect(screen.getByTestId('next-interaction')).toHaveTextContent(outcome === 'success' ? 'Call B' : 'Call A')
    expect(screen.getByRole('textbox', { name: 'Activity draft' })).toBe(draft)
    expect(draft).toHaveValue('Unsaved activity notes')
    expect(draft).toHaveFocus()
    expect(screen.queryByText('spinner')).not.toBeInTheDocument()
    expect(screen.queryByTestId('error-message')).not.toBeInTheDocument()
  })

  it.each(['success', 'failure'] as const)('ignores an older overlapping refresh that finishes with %s', async (outcome) => {
    const older = deferred<ReturnType<typeof overview>>()
    const newer = deferred<ReturnType<typeof overview>>()
    readApiResultOrThrowMock
      .mockResolvedValueOnce(overview('Initial'))
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise)
    renderWithProviders(<CompanyDetailPage params={{ id: companyId }} />)
    expect(await screen.findByTestId('next-interaction')).toHaveTextContent('Initial')
    fireEvent.click(screen.getByTestId('tab-activities'))
    let olderRefresh: void | Promise<void>
    let newerRefresh: void | Promise<void>
    act(() => {
      olderRefresh = latestActivitiesRefresh?.()
      newerRefresh = latestActivitiesRefresh?.()
    })
    expect(readApiResultOrThrowMock).toHaveBeenCalledTimes(3)

    await act(async () => {
      newer.resolve(overview('Newest'))
      await newerRefresh
    })
    expect(screen.getByTestId('next-interaction')).toHaveTextContent('Newest')

    await act(async () => {
      if (outcome === 'success') older.resolve(overview('Stale'))
      else older.reject(Object.assign(new Error('Stale not found'), { status: 404 }))
      await olderRefresh
    })
    expect(screen.getByTestId('next-interaction')).toHaveTextContent('Newest')
    expect(screen.queryByTestId('record-not-found')).not.toBeInTheDocument()
    expect(screen.queryByTestId('error-message')).not.toBeInTheDocument()
    expect(screen.queryByText('spinner')).not.toBeInTheDocument()
    expect(reportErrorMock).not.toHaveBeenCalled()
  })

  it.each([
    ['enabled', true],
    ['absent', false],
  ])('keeps the current overview when the refresh fails (telemetry %s)', async (_label, enabled) => {
    if (!enabled) disposeErrorReporter?.()
    const failure = Object.assign(new Error('Network down'), { status: 500 })
    readApiResultOrThrowMock
      .mockResolvedValueOnce(overview('Call A'))
      .mockRejectedValueOnce(failure)
    renderWithProviders(<CompanyDetailPage params={{ id: companyId }} />)

    expect(await screen.findByTestId('next-interaction')).toHaveTextContent('Call A')
    fireEvent.click(screen.getByTestId('tab-activities'))
    fireEvent.click(await screen.findByTestId('activities-refresh'))

    await waitFor(() => {
      expect(readApiResultOrThrowMock).toHaveBeenCalledTimes(2)
    })
    await waitFor(() => {
      expect(screen.getByTestId('next-interaction')).toHaveTextContent('Call A')
    })
    expect(screen.queryByTestId('error-message')).not.toBeInTheDocument()
    if (enabled) {
      expect(reportErrorMock).toHaveBeenCalledTimes(1)
      expect(reportErrorMock).toHaveBeenCalledWith(failure, expect.objectContaining({
        module: 'customers',
        code: 'customers.company_overview_refresh_failed',
      }))
    } else {
      expect(reportErrorMock).not.toHaveBeenCalled()
    }
  })

  it('reports and flashes an unexpected failure while applying the legacy health without sending the value', async () => {
    const failure = Object.assign(new Error('Server exploded'), { status: 500 })
    jest.mocked(apiCallOrThrow).mockRejectedValueOnce(failure)
    readApiResultOrThrowMock.mockResolvedValue(overview('Call A'))
    renderWithProviders(<CompanyDetailPage params={{ id: companyId }} />)
    fireEvent.click(await screen.findByTestId('apply-legacy-health'))
    await waitFor(() => {
      expect(reportErrorMock).toHaveBeenCalledWith(failure, { module: 'customers', code: 'customers.company_legacy_health_update_failed' })
    })
    expect(JSON.stringify(reportErrorMock.mock.calls)).not.toContain('healthy')
    expect(flash).toHaveBeenCalledWith('Server exploded', 'error')
  })

  describe('interaction undo', () => {
    const companyReads = () => readApiResultOrThrowMock.mock.calls
      .filter(([url]) => String(url).startsWith(`/api/customers/companies/${companyId}?`)).length

    it('reloads the company when an activity is undone while the activities tab is closed', async () => {
      readApiResultOrThrowMock.mockResolvedValueOnce(overview('Call A')).mockResolvedValue(overview('Call A undone'))
      renderWithProviders(<CompanyDetailPage params={{ id: companyId }} />)
      expect(await screen.findByTestId('next-interaction')).toHaveTextContent('Call A')
      undoInteractionOperation('undo-company-v1-closed-tab')
      await waitFor(() => expect(screen.getByTestId('next-interaction')).toHaveTextContent('Call A undone'))
      expect(companyReads()).toBe(2)
    })

    it('hands the success refresh to the guarded mutation so a conflict retry replays it', async () => {
      readApiResultOrThrowMock.mockResolvedValue(overview('Call A'))
      renderWithProviders(<CompanyDetailPage params={{ id: companyId }} />)
      expect(await screen.findByTestId('next-interaction')).toHaveTextContent('Call A')
      fireEvent.click(screen.getByTestId('tab-activities'))
      await screen.findByTestId('activities-refresh')
      const onSuccess = jest.fn()

      await act(async () => {
        await latestActivitiesRunner?.(async () => 'saved', { operation: 'completeActivity' }, onSuccess)
      })

      expect(onSuccess).toHaveBeenCalledTimes(1)
    })

    it('leaves the undo refresh to the mounted activities tab', async () => {
      readApiResultOrThrowMock.mockResolvedValue(overview('Call A'))
      renderWithProviders(<CompanyDetailPage params={{ id: companyId }} />)
      expect(await screen.findByTestId('next-interaction')).toHaveTextContent('Call A')
      fireEvent.click(screen.getByTestId('tab-activities'))
      await screen.findByTestId('activities-refresh')
      undoInteractionOperation('undo-company-v1-open-tab')
      await act(async () => { await Promise.resolve() })
      expect(companyReads()).toBe(1)
    })
  })

  it('ignores a refresh callback retained from the previous company', async () => {
    const otherCompanyId = '2408107d-0000-4000-8000-000000000002'
    readApiResultOrThrowMock
      .mockResolvedValueOnce(overview('Call A'))
      .mockResolvedValueOnce(overview('Call B', otherCompanyId))
      .mockResolvedValue(overview('Stale A'))
    const { rerender } = renderWithProviders(<CompanyDetailPage params={{ id: companyId }} />)
    expect(await screen.findByTestId('next-interaction')).toHaveTextContent('Call A')
    fireEvent.click(screen.getByTestId('tab-activities'))
    await screen.findByTestId('activities-refresh')
    // Mark done on company A is still in flight and holds A's refresh callback.
    const retainedRefresh = latestActivitiesRefresh
    expect(retainedRefresh).toBeDefined()

    rerender(<CompanyDetailPage params={{ id: otherCompanyId }} />)
    await waitFor(() => {
      expect(screen.getByTestId('next-interaction')).toHaveTextContent('Call B')
    })

    await act(async () => {
      await retainedRefresh?.()
    })
    expect(screen.getByTestId('next-interaction')).toHaveTextContent('Call B')
    expect(readApiResultOrThrowMock).toHaveBeenCalledTimes(2)
    expect(screen.queryByTestId('record-not-found')).not.toBeInTheDocument()
  })

  it.each([
    ['fails', Object.assign(new Error('Server exploded'), { status: 500 }), 'error-message'],
    ['is not found', Object.assign(new Error('Not found'), { status: 404 }), 'record-not-found'],
  ])('shows the original company again after another company %s', async (_label, failure, failureTestId) => {
    const otherCompanyId = '2408107d-0000-4000-8000-000000000002'
    readApiResultOrThrowMock
      .mockResolvedValueOnce(overview('Call A'))
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce(overview('Call A again'))
    const { rerender } = renderWithProviders(<CompanyDetailPage params={{ id: companyId }} />)
    expect(await screen.findByTestId('next-interaction')).toHaveTextContent('Call A')

    rerender(<CompanyDetailPage params={{ id: otherCompanyId }} />)
    expect(await screen.findByTestId(failureTestId)).toBeInTheDocument()

    rerender(<CompanyDetailPage params={{ id: companyId }} />)
    await waitFor(() => {
      expect(screen.getByTestId('next-interaction')).toHaveTextContent('Call A again')
    })
    expect(screen.queryByTestId(failureTestId)).not.toBeInTheDocument()
  })
})
