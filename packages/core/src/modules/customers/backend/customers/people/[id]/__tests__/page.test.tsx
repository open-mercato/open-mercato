/**
 * @jest-environment jsdom
 */

// Regression coverage for issue #6158: opening the person detail page with a
// malformed id must show the same localized not-found state as a well-formed
// but missing id — never the raw, untranslated server error text.

import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import PersonDetailPage from '../page'
import { clearAllOperations, markUndoSuccess, pushOperation, setOperationOwner } from '@open-mercato/ui/backend/operations/store'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { extractOptimisticLockConflict, extractRecordLockConflict } from '@open-mercato/ui/backend/utils/optimisticLock'
import { dismissRecordConflict, getRecordConflictForTest, surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'


const readApiResultOrThrowMock = jest.fn()
let saveDisplayName: ((value: string) => Promise<void>) | undefined
const scopedHeaders: Array<Record<string, string>> = []
let customFieldsSubmit: ((values: Record<string, unknown>) => Promise<void>) | undefined
let latestActivitiesRefresh: (() => void) | undefined
type ActivitiesRunner = (
  operation: () => Promise<unknown>,
  mutationPayload?: Record<string, unknown>,
  onSuccess?: () => void | Promise<void>,
) => Promise<unknown>
let latestActivitiesRunner: ActivitiesRunner | undefined

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => ({ get: () => null }),
  usePathname: () => '/backend/customers/people/test',
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({
    isReady: true,
    payload: { grantedFeatures: ['customers.activities.view', 'customers.activities.manage'] },
  }),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props}>{children}</button>,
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
  withScopedApiRequestHeaders: (headers: Record<string, string>, run: () => Promise<unknown>) => {
    scopedHeaders.push(headers)
    return run()
  },
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn(async () => true), ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  NotesSection: () => null,
  RecordNotFoundState: ({ label }: { label: string }) => <div data-testid="record-not-found">{label}</div>,
  ErrorMessage: ({ label }: { label: string }) => <div data-testid="error-message">{label}</div>,
  DetailFieldsSection: () => null,
}))

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  InjectionSpot: () => null,
  useInjectionWidgets: () => ({ widgets: [] }),
}))

const runMutationSpy = jest.fn(async <T,>({ operation, onSuccess }: {
      operation: () => Promise<T>
      onSuccess?: () => void | Promise<void>
    }) => {
      const result = await operation()
      await onSuccess?.()
      return result
    })
let capturedNotesAdapterOptions: { runMutation?: (...args: unknown[]) => Promise<unknown> } | undefined

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: runMutationSpy,
    retryLastMutation: async () => true,
  }),
}))

jest.mock('../../../../../components/detail/notesAdapter', () => {
  const actual = jest.requireActual('../../../../../components/detail/notesAdapter')
  return {
    ...actual,
    createCustomerNotesAdapter: (translator: unknown, options: { runMutation?: (...args: unknown[]) => Promise<unknown> }) => {
      capturedNotesAdapterOptions = options
      return actual.createCustomerNotesAdapter(translator, options)
    },
  }
})

jest.mock('@open-mercato/ui/backend/messages', () => ({
  SendObjectMessageDialog: () => null,
}))

jest.mock('../../../../../components/detail/ActivitiesSection', () => ({
  ActivitiesSection: ({ onDataRefresh, runGuardedMutation }: {
    onDataRefresh?: () => void
    runGuardedMutation?: ActivitiesRunner
  }) => {
    latestActivitiesRefresh = onDataRefresh
    latestActivitiesRunner = runGuardedMutation
    return <div data-testid="activities-section" />
  },
}))
jest.mock('../../../../../components/detail/TagsSection', () => ({ TagsSection: () => null }))
jest.mock('../../../../../components/detail/DealsSection', () => ({ DealsSection: () => null }))
jest.mock('../../../../../components/detail/AddressesSection', () => ({ AddressesSection: () => null }))
jest.mock('../../../../../components/detail/TasksSection', () => ({ TasksSection: () => null }))
jest.mock('../../../../../components/detail/PersonHighlights', () => ({
  PersonHighlights: ({ onDisplayNameSave }: { onDisplayNameSave: typeof saveDisplayName }) => {
    saveDisplayName = onDisplayNameSave
    return null
  },
}))
jest.mock('../../../../../components/detail/CustomDataSection', () => ({
  CustomDataSection: ({ onSubmit }: { onSubmit: typeof customFieldsSubmit }) => {
    customFieldsSubmit = onSubmit
    return <div data-testid="custom-data-section" />
  },
}))
jest.mock('../../../../../components/detail/DetailTabsLayout', () => ({
  DetailTabsLayout: ({
    tabs,
    onTabChange,
    children,
  }: {
    tabs: Array<{ id: string; label: string }>
    onTabChange: (id: string) => void
    children: React.ReactNode
  }) => (
    <div>
      {tabs.map((tab) => (
        <button key={tab.id} type="button" data-testid={`tab-${tab.id}`} onClick={() => onTabChange(tab.id)}>
          {tab.label}
        </button>
      ))}
      {children}
    </div>
  ),
}))
jest.mock('../../../../../components/detail/InlineEditors', () => ({
  renderLinkedInDisplay: () => null,
  renderTwitterDisplay: () => null,
  renderMultilineMarkdownDisplay: () => null,
  InlineDictionaryEditor: () => null,
}))

describe('CustomerPersonDetailPage — malformed id handling (#6158)', () => {
  beforeEach(() => {
    readApiResultOrThrowMock.mockReset()
  })

  it('shows the localized not-found state — not the raw server error text — when the id is malformed (400)', async () => {
    readApiResultOrThrowMock.mockRejectedValue(
      Object.assign(new Error('Invalid person id'), { status: 400 }),
    )

    renderWithProviders(<PersonDetailPage params={{ id: 'not-a-valid-uuid' }} />)

    await waitFor(() => {
      expect(screen.getByTestId('record-not-found')).toBeInTheDocument()
    })
    expect(screen.getByTestId('record-not-found')).toHaveTextContent('Person not found')
    expect(screen.queryByText(/Invalid person id/i)).not.toBeInTheDocument()
    expect(screen.queryByTestId('error-message')).not.toBeInTheDocument()
  })

  it('still shows the not-found state for a well-formed but missing id (404)', async () => {
    readApiResultOrThrowMock.mockRejectedValue(
      Object.assign(new Error('Person not found'), { status: 404 }),
    )

    renderWithProviders(<PersonDetailPage params={{ id: '2408107d-0000-4000-8000-000000000099' }} />)

    await waitFor(() => {
      expect(screen.getByTestId('record-not-found')).toBeInTheDocument()
    })
    expect(screen.queryByTestId('error-message')).not.toBeInTheDocument()
  })

  it('keeps the generic error state for unexpected failures (500)', async () => {
    readApiResultOrThrowMock.mockRejectedValue(
      Object.assign(new Error('Boom'), { status: 500 }),
    )

    renderWithProviders(<PersonDetailPage params={{ id: '2408107d-0000-4000-8000-000000000099' }} />)

    await waitFor(() => {
      expect(screen.getByTestId('error-message')).toBeInTheDocument()
    })
    expect(screen.queryByTestId('record-not-found')).not.toBeInTheDocument()
  })

  it('wires createCustomerNotesAdapter with runMutationWithContext (#11204)', async () => {
    capturedNotesAdapterOptions = undefined
    runMutationSpy.mockClear()
    readApiResultOrThrowMock.mockRejectedValue(
      Object.assign(new Error('Person not found'), { status: 404 }),
    )

    renderWithProviders(<PersonDetailPage params={{ id: '2408107d-0000-4000-8000-000000000099' }} />)

    await waitFor(() => {
      expect(capturedNotesAdapterOptions?.runMutation).toBeDefined()
    })
    await capturedNotesAdapterOptions!.runMutation!(async () => 'ok', { operation: 'createNote' })
    expect(runMutationSpy).toHaveBeenCalledWith(expect.objectContaining({
      mutationPayload: { operation: 'createNote' },
      context: expect.objectContaining({ resourceKind: 'customers.person' }),
    }))
  })
})

describe('CustomerPersonDetailPage — inline custom-field save errors', () => {
  const personId = '2408107d-0000-4000-8000-000000000002'
  const updatedAt = '2026-12-01T10:00:00.000Z'
  const currentUpdatedAt = '2026-12-01T10:01:00.000Z'

  beforeEach(() => {
    customFieldsSubmit = undefined
    jest.mocked(apiCallOrThrow).mockReset()
    readApiResultOrThrowMock.mockResolvedValue({
      person: { id: personId, displayName: 'Ada Lovelace', updatedAt },
      profile: null,
      customFields: { cf_product: 'saved-product' },
      tags: [], comments: [], activities: [], deals: [], todos: [],
    })
  })

  afterEach(() => dismissRecordConflict())

  async function submitWithError(error: unknown): Promise<unknown> {
    jest.mocked(apiCallOrThrow).mockRejectedValueOnce(error)
    renderWithProviders(<PersonDetailPage params={{ id: personId }} />)
    await screen.findByTestId('custom-data-section')
    let caught: unknown
    await act(async () => {
      try {
        await customFieldsSubmit?.({ cf_product: 'draft-product' })
      } catch (error) {
        caught = error
      }
    })
    expect(apiCallOrThrow).toHaveBeenCalledWith(
      '/api/customers/people',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ id: personId, customFields: { product: 'draft-product' } }),
      }),
      expect.objectContaining({ errorMessage: expect.any(String) }),
    )
    return caught
  }

  it.each([
    ['en', 'This record was modified by someone else. Refresh and try again.'],
    ['pl', 'Ten rekord został zmodyfikowany przez kogoś innego. Odśwież i spróbuj ponownie.'],
  ])('preserves optimistic conflict identity and localized presentation (%s)', async (_locale, message) => {
    const body = {
      error: 'record_modified', code: 'optimistic_lock_conflict',
      expectedUpdatedAt: updatedAt, currentUpdatedAt,
    }
    const conflict = Object.assign(new Error('record_modified'), { status: 409, body })
    const caught = await submitWithError(conflict)
    expect(caught).toBe(conflict)
    expect(extractOptimisticLockConflict(caught)).toEqual(body)
    const translate = jest.fn(() => message)
    expect(surfaceRecordConflict(caught, translate)).toBe(true)
    expect(translate).toHaveBeenCalledWith('ui.forms.flash.recordModified', expect.any(String))
    expect(getRecordConflictForTest()).toMatchObject({ message, currentUpdatedAt })
    expect(getRecordConflictForTest()?.message).not.toContain('record_modified')
  })

  it('preserves enterprise record-lock conflict identity and merge metadata', async () => {
    const body = {
      error: 'record_modified', code: 'record_lock_conflict',
      lock: { id: 'lock-id' }, conflict: { fields: ['product'] },
    }
    const conflict = Object.assign(new Error('record_modified'), { status: 409, body })
    const caught = await submitWithError(conflict)
    expect(caught).toBe(conflict)
    expect(extractRecordLockConflict(caught)).toEqual(body)
  })

  it('still maps ordinary validation errors to custom-field form keys', async () => {
    const error = Object.assign(new Error('Invalid input'), {
      status: 422, fieldErrors: { product: 'Choose a product', cf_memo: 'Memo is required' },
    })
    const caught = await submitWithError(error)
    expect(caught).not.toBe(error)
    expect(caught).toMatchObject({
      message: 'Choose a product',
      fieldErrors: { cf_product: 'Choose a product', cf_memo: 'Memo is required' },
    })
    expect(surfaceRecordConflict(caught, () => 'Conflict')).toBe(false)
  })
})


describe('person edits under All organizations (#11000)', () => {
  const version = '2026-12-01T10:00:00.000Z'
  const nextVersion = '2026-12-01T10:01:00.000Z'

  beforeEach(() => {
    scopedHeaders.length = 0
    saveDisplayName = undefined
    customFieldsSubmit = undefined
    jest.mocked(apiCallOrThrow).mockReset().mockResolvedValue({ result: { updatedAt: nextVersion } } as never)
  })

  it.each(['org-a', 'org-b'])('uses the loaded %s for scalar and custom-field edits, preserving record versions', async (organizationId) => {
    const personId = `person-${organizationId}`
    readApiResultOrThrowMock.mockResolvedValue({
      person: { id: personId, organizationId, displayName: 'Before', updatedAt: version },
      profile: null, customFields: {}, tags: [], comments: [], activities: [], deals: [], todos: [],
    })
    renderWithProviders(<PersonDetailPage params={{ id: personId }} />)
    await screen.findByTestId('custom-data-section')
    await act(async () => { await saveDisplayName?.('After') })
    await act(async () => { await customFieldsSubmit?.({ cf_product: 'chosen' }) })
    const writes = jest.mocked(apiCallOrThrow).mock.calls.map((call) => JSON.parse(String(call[1]?.body)))
    expect(writes).toEqual([
      { id: personId, organizationId, displayName: 'After' },
      { id: personId, organizationId, customFields: { product: 'chosen' } },
    ])
    expect(scopedHeaders).toEqual([
      { 'x-om-ext-optimistic-lock-expected-updated-at': version },
      { 'x-om-ext-optimistic-lock-expected-updated-at': nextVersion },
    ])
  })

  it('uses the new version after a custom-field save followed by another edit', async () => {
    const personId = 'person-org-b'
    readApiResultOrThrowMock.mockResolvedValue({
      person: { id: personId, organizationId: 'org-b', displayName: 'Before', updatedAt: version },
      profile: null, customFields: {}, tags: [], comments: [], activities: [], deals: [], todos: [],
    })
    renderWithProviders(<PersonDetailPage params={{ id: personId }} />)
    await screen.findByTestId('custom-data-section')
    await act(async () => { await customFieldsSubmit?.({ cf_product: 'chosen' }) })
    await act(async () => { await saveDisplayName?.('After') })
    expect(scopedHeaders).toEqual([
      { 'x-om-ext-optimistic-lock-expected-updated-at': version },
      { 'x-om-ext-optimistic-lock-expected-updated-at': nextVersion },
    ])
  })

  it.each([403, 409])('propagates a denied or stale scalar write (%s) without updating the record', async (status) => {
    readApiResultOrThrowMock.mockResolvedValue({
      person: { id: 'person-a', organizationId: 'org-a', displayName: 'Before', updatedAt: version },
      profile: null, customFields: {}, tags: [], comments: [], activities: [], deals: [], todos: [],
    })
    const error = Object.assign(new Error('Rejected'), { status })
    jest.mocked(apiCallOrThrow).mockRejectedValue(error)
    renderWithProviders(<PersonDetailPage params={{ id: 'person-a' }} />)
    await screen.findByTestId('custom-data-section')
    await act(async () => { await expect(saveDisplayName?.('After')).rejects.toBe(error) })
    expect(apiCallOrThrow).toHaveBeenCalledTimes(1)
    expect(scopedHeaders).toEqual([{ 'x-om-ext-optimistic-lock-expected-updated-at': version }])
  })
})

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

describe('CustomerPersonDetailPage — refresh after activity changes', () => {
  const personId = '2408107d-0000-4000-8000-000000000003'
  const personReads = () => readApiResultOrThrowMock.mock.calls
    .filter(([url]) => String(url).startsWith(`/api/customers/people/${personId}?`)).length

  beforeEach(() => {
    latestActivitiesRefresh = undefined
    readApiResultOrThrowMock.mockReset()
    readApiResultOrThrowMock.mockResolvedValue({
      person: { id: personId, displayName: 'Ada Lovelace', updatedAt: '2026-12-01T10:00:00.000Z' },
      profile: null,
      customFields: {},
      tags: [], comments: [], activities: [], deals: [], todos: [],
    })
    act(() => {
      clearAllOperations()
    })
  })

  it('reloads the person after a change in the activities tab', async () => {
    renderWithProviders(<PersonDetailPage params={{ id: personId }} />)
    await waitFor(() => expect(personReads()).toBe(1))
    fireEvent.click(await screen.findByTestId('tab-activities'))
    await screen.findByTestId('activities-section')
    await act(async () => { await latestActivitiesRefresh?.() })
    expect(personReads()).toBe(2)
  })

  it('reloads the person when an activity is undone while the activities tab is closed', async () => {
    renderWithProviders(<PersonDetailPage params={{ id: personId }} />)
    await waitFor(() => expect(personReads()).toBe(1))
    undoInteractionOperation('undo-person-v1-closed-tab')
    await waitFor(() => expect(personReads()).toBe(2))
  })

  it('hands the success refresh to the guarded mutation so a conflict retry replays it', async () => {
    renderWithProviders(<PersonDetailPage params={{ id: personId }} />)
    await waitFor(() => expect(personReads()).toBe(1))
    fireEvent.click(await screen.findByTestId('tab-activities'))
    await screen.findByTestId('activities-section')
    const onSuccess = jest.fn()

    await act(async () => {
      await latestActivitiesRunner?.(async () => 'saved', { operation: 'completeActivity' }, onSuccess)
    })

    expect(onSuccess).toHaveBeenCalledTimes(1)
  })

  it('leaves the undo refresh to the mounted activities tab', async () => {
    renderWithProviders(<PersonDetailPage params={{ id: personId }} />)
    await waitFor(() => expect(personReads()).toBe(1))
    fireEvent.click(await screen.findByTestId('tab-activities'))
    await screen.findByTestId('activities-section')
    undoInteractionOperation('undo-person-v1-open-tab')
    await act(async () => { await Promise.resolve() })
    expect(personReads()).toBe(1)
  })
})
