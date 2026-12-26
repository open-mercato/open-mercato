/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { ActivityLogTab } from '../ActivityLogTab'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { clearAllOperations, markUndoSuccess, pushOperation, setOperationOwner } from '@open-mercato/ui/backend/operations/store'
import { ActivitiesSection as CustomerActivitiesSection } from '../ActivitiesSection'

const activityTimelineMock = jest.fn((_props: unknown) => null)
const activityTimelineFiltersMock = jest.fn((_props: { refreshKey?: number }) => null)
const readApiResultOrThrowMock = jest.fn()
const apiCallOrThrowMock = jest.fn()
const scopedHeadersMock = jest.fn()
const confirmMock = jest.fn(async (..._args: unknown[]) => true)
const surfaceRecordConflictMock = jest.fn<boolean, unknown[]>(() => false)

let mockCanDeleteActivity = true

jest.mock('../hooks/useActivityDeleteAccess', () => ({
  useActivityDeleteAccess: () => () => mockCanDeleteActivity,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCallOrThrow: (...args: unknown[]) => apiCallOrThrowMock(...args),
  readApiResultOrThrow: (...args: unknown[]) => readApiResultOrThrowMock(...args),
  withScopedApiRequestHeaders: (headers: Record<string, string>, operation: () => unknown) => {
    scopedHeadersMock(headers)
    return operation()
  },
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: (...args: unknown[]) => confirmMock(...args),
    ConfirmDialogElement: null,
  }),
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: (...args: unknown[]) => surfaceRecordConflictMock(...args),
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  createCrud: jest.fn(),
  updateCrud: jest.fn(),
  deleteCrud: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 'scope-v1',
}))

jest.mock('@open-mercato/core/modules/dictionaries/components/dictionaryAppearance', () => ({
  renderDictionaryColor: jest.fn(),
  renderDictionaryIcon: jest.fn(),
}))

jest.mock('../hooks/useCustomerDictionary', () => ({
  useCustomerDictionary: () => ({ data: { map: {} } }),
  ensureCustomerDictionary: jest.fn(async () => ({ entries: [], map: {} })),
  invalidateCustomerDictionary: jest.fn(async () => undefined),
}))

jest.mock('../hooks/useCustomFieldDisplay', () => ({
  useCustomFieldDisplay: () => ({
    definitions: [],
    dictionaryMapsByKey: {},
    isLoading: false,
    error: null,
  }),
}))

jest.mock('../CustomFieldValuesList', () => ({
  CustomFieldValuesList: () => null,
}))

jest.mock('../ActivityTimelineFilters', () => ({
  ActivityTimelineFilters: (props: { refreshKey?: number }) => activityTimelineFiltersMock(props),
}))

const sampleActivity = (overrides: Record<string, unknown>) => ({
  status: 'done',
  scheduledAt: null,
  occurredAt: '2026-03-29T09:00:00.000Z',
  createdAt: '2026-03-29T09:00:00.000Z',
  updatedAt: '2026-03-29T09:00:00.000Z',
  ...overrides,
})

jest.mock('../hooks/useCanManageInteractions', () => ({ useCanManageInteractions: () => true }))
jest.mock('../InlineActivityComposer', () => ({ InlineActivityComposer: () => null }))
jest.mock('../PlannedActivitiesSection', () => ({ PlannedActivitiesSection: () => null }))

jest.mock('../ActivityTimeline', () => ({
  ActivityTimeline: (props: unknown) => {
    activityTimelineMock(props)
    return null
  },
}))

describe('Customer ActivitiesSection wrapper', () => {
  beforeEach(() => {
    activityTimelineMock.mockClear()
    activityTimelineFiltersMock.mockClear()
    act(() => {
      setOperationOwner('user', { tenantId: 'tenant', organizationId: 'organization' })
      clearAllOperations()
    })
    readApiResultOrThrowMock.mockReset()
    apiCallOrThrowMock.mockReset()
    scopedHeadersMock.mockClear()
    confirmMock.mockClear()
    confirmMock.mockResolvedValue(true)
  })

  it('loads only legacy history and omits completion for an activities-only role', async () => {
    readApiResultOrThrowMock.mockResolvedValue({ items: [] })
    renderWithProviders(
      <CustomerActivitiesSection
        entityId="company-123"
        canViewInteractions={false}
        canMarkDone={false}
        addActionLabel="Log activity"
        emptyState={{ title: 'No activities logged yet', actionLabel: 'Log activity' }}
      />,
    )
    await waitFor(() => {
      expect(readApiResultOrThrowMock).toHaveBeenCalledWith(expect.stringContaining('/api/customers/activities?'))
    })
    expect(readApiResultOrThrowMock).not.toHaveBeenCalledWith(expect.stringContaining('/api/customers/interactions?'))
    expect(activityTimelineFiltersMock.mock.calls.at(-1)?.[0].canViewInteractions).toBe(false)
    const calls = activityTimelineMock.mock.calls as unknown as Array<[{ onMarkDone?: unknown }]>
    expect(calls.length).toBeGreaterThan(0)
    expect(calls.at(-1)?.[0].onMarkDone).toBeUndefined()
  })

  it('loads canonical interactions without hitting the legacy activities route', async () => {
    readApiResultOrThrowMock.mockResolvedValue({ items: [] })
    const props = {
      entityId: 'company-123',
      useCanonicalInteractions: true,
      addActionLabel: 'Log activity',
      emptyState: {
        title: 'No activities logged yet',
        actionLabel: 'Log activity',
      },
    }

    renderWithProviders(<CustomerActivitiesSection {...props} runGuardedMutation={(operation) => operation()} />)

    await waitFor(() => {
      expect(readApiResultOrThrowMock).toHaveBeenCalledWith(
        '/api/customers/interactions?entityId=company-123&limit=50&sortField=activityDate&sortDir=desc&excludeInteractionType=task',
      )
    })
    expect(readApiResultOrThrowMock).not.toHaveBeenCalledWith(expect.stringContaining('/api/customers/activities?'))
  })

  it('sorts upcoming canonical interactions ahead of historical activity items', async () => {
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(new Date('2026-03-30T12:00:00.000Z').getTime())
    readApiResultOrThrowMock.mockResolvedValue({
      items: [
        {
          id: 'old-history',
          interactionType: 'call',
          status: 'done',
          occurredAt: '2026-03-20T10:00:00.000Z',
          scheduledAt: null,
          createdAt: '2026-03-20T10:00:00.000Z',
          updatedAt: '2026-03-20T10:00:00.000Z',
        },
        {
          id: 'upcoming-later',
          interactionType: 'meeting',
          status: 'planned',
          occurredAt: null,
          scheduledAt: '2026-04-02T09:00:00.000Z',
          createdAt: '2026-03-28T10:00:00.000Z',
          updatedAt: '2026-03-28T10:00:00.000Z',
        },
        {
          id: 'recent-history',
          interactionType: 'email',
          status: 'done',
          occurredAt: '2026-03-28T12:00:00.000Z',
          scheduledAt: null,
          createdAt: '2026-03-28T12:00:00.000Z',
          updatedAt: '2026-03-28T12:00:00.000Z',
        },
        {
          id: 'upcoming-soon',
          interactionType: 'note',
          status: 'planned',
          occurredAt: null,
          scheduledAt: '2026-03-31T09:00:00.000Z',
          createdAt: '2026-03-29T10:00:00.000Z',
          updatedAt: '2026-03-29T10:00:00.000Z',
        },
      ],
    })

    renderWithProviders(
      <CustomerActivitiesSection
        entityId="company-123"
        useCanonicalInteractions
        addActionLabel="Log activity"
        emptyState={{
          title: 'No activities logged yet',
          actionLabel: 'Log activity',
        }}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    await waitFor(() => {
      const latestProps = activityTimelineMock.mock.calls[activityTimelineMock.mock.calls.length - 1]?.[0] as {
        activities: Array<{ id: string }>
      }
      expect(latestProps.activities).toHaveLength(4)
    })
    const timelineProps = activityTimelineMock.mock.calls[activityTimelineMock.mock.calls.length - 1]?.[0] as {
      activities: Array<{ id: string }>
    }

    expect(timelineProps.activities.map((item) => item.id)).toEqual([
      'upcoming-soon',
      'upcoming-later',
      'recent-history',
      'old-history',
    ])

    nowSpy.mockRestore()
  })

  it('loads additional canonical pages when the timeline requests more activity history', async () => {
    readApiResultOrThrowMock.mockImplementation((url: string) => {
      if (url.includes('cursor=cursor-2')) {
        return Promise.resolve({
          items: [
            {
              id: 'page-2',
              interactionType: 'email',
              status: 'done',
              occurredAt: '2026-03-27T09:00:00.000Z',
              scheduledAt: null,
              createdAt: '2026-03-27T09:00:00.000Z',
              updatedAt: '2026-03-27T09:00:00.000Z',
            },
          ],
        })
      }

      return Promise.resolve({
        items: [
          {
            id: 'page-1',
            interactionType: 'call',
            status: 'done',
            occurredAt: '2026-03-29T09:00:00.000Z',
            scheduledAt: null,
            createdAt: '2026-03-29T09:00:00.000Z',
            updatedAt: '2026-03-29T09:00:00.000Z',
          },
        ],
        nextCursor: 'cursor-2',
      })
    })

    renderWithProviders(
      <CustomerActivitiesSection
        entityId="company-123"
        useCanonicalInteractions
        addActionLabel="Log activity"
        emptyState={{
          title: 'No activities logged yet',
          actionLabel: 'Log activity',
        }}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Load more' })).toBeInTheDocument()
    })

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Load more' })) })

    await waitFor(() => {
      expect(readApiResultOrThrowMock).toHaveBeenCalledWith(
        expect.stringContaining('cursor=cursor-2'),
      )
    })

    const timelineProps = activityTimelineMock.mock.calls[activityTimelineMock.mock.calls.length - 1]?.[0] as {
      activities: Array<{ id: string }>
    }

    expect(timelineProps.activities.map((item) => item.id)).toEqual(['page-1', 'page-2'])
  })

  it('filters timeline by search term across title, body, and author', async () => {
    readApiResultOrThrowMock.mockResolvedValue({
      items: [
        sampleActivity({ id: 'meeting-1', interactionType: 'meeting', title: 'Q2 review with Sarah', body: null, authorName: 'Jan Kowalski' }),
        sampleActivity({ id: 'email-1', interactionType: 'email', title: 'Pricing PDF', body: 'Three pricing variants attached', authorName: 'Oliwia Z.' }),
        sampleActivity({ id: 'call-1', interactionType: 'call', title: 'Discovery call', body: 'Budget confirmed', authorName: 'Anna Nowak' }),
      ],
    })

    renderWithProviders(
      <CustomerActivitiesSection
        entityId="company-123"
        useCanonicalInteractions
        addActionLabel="Log activity"
        emptyState={{ title: 'No activities logged yet', actionLabel: 'Log activity' }}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    await waitFor(() => {
      const props = activityTimelineMock.mock.calls.at(-1)?.[0] as { activities: Array<{ id: string }> }
      expect(props.activities).toHaveLength(3)
    })

    const searchInput = screen.getByRole('searchbox', { name: /search interaction history/i })

    fireEvent.change(searchInput, { target: { value: 'pricing' } })
    await waitFor(() => {
      const props = activityTimelineMock.mock.calls.at(-1)?.[0] as { activities: Array<{ id: string }> }
      expect(props.activities.map((item) => item.id)).toEqual(['email-1'])
    })

    fireEvent.change(searchInput, { target: { value: 'jan' } })
    await waitFor(() => {
      const props = activityTimelineMock.mock.calls.at(-1)?.[0] as { activities: Array<{ id: string }> }
      expect(props.activities.map((item) => item.id)).toEqual(['meeting-1'])
    })

    fireEvent.change(searchInput, { target: { value: 'Budget' } })
    await waitFor(() => {
      const props = activityTimelineMock.mock.calls.at(-1)?.[0] as { activities: Array<{ id: string }> }
      expect(props.activities.map((item) => item.id)).toEqual(['call-1'])
    })

    fireEvent.change(searchInput, { target: { value: '   ' } })
    await waitFor(() => {
      const props = activityTimelineMock.mock.calls.at(-1)?.[0] as { activities: Array<{ id: string }> }
      expect(props.activities.map((item) => item.id)).toEqual(['meeting-1', 'email-1', 'call-1'])
    })
  })

  it('focuses the search input when Cmd+1 / Ctrl+1 is pressed', async () => {
    readApiResultOrThrowMock.mockResolvedValue({ items: [] })

    renderWithProviders(
      <CustomerActivitiesSection
        entityId="company-123"
        useCanonicalInteractions
        addActionLabel="Log activity"
        emptyState={{ title: 'No activities logged yet', actionLabel: 'Log activity' }}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    const searchInput = await screen.findByRole('searchbox', { name: /search interaction history/i })
    expect(document.activeElement).not.toBe(searchInput)

    fireEvent.keyDown(window, { key: '1', metaKey: true })
    expect(document.activeElement).toBe(searchInput)

    searchInput.blur()
    expect(document.activeElement).not.toBe(searchInput)

    fireEvent.keyDown(window, { key: '1', ctrlKey: true })
    expect(document.activeElement).toBe(searchInput)
  })

  it('does not bind the Cmd+1 shortcut when entityId is missing', async () => {
    renderWithProviders(
      <CustomerActivitiesSection
        entityId={null}
        useCanonicalInteractions
        addActionLabel="Log activity"
        emptyState={{ title: 'No activities logged yet', actionLabel: 'Log activity' }}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    const searchInput = await screen.findByRole('searchbox', { name: /search interaction history/i })
    fireEvent.keyDown(window, { key: '1', metaKey: true })
    expect(document.activeElement).not.toBe(searchInput)
  })

  it('appends each legacy page once and skips an exhausted canonical stream', async () => {
    const legacyPagesRequested: number[] = []
    readApiResultOrThrowMock.mockImplementation((url: string) => {
      if (url.startsWith('/api/customers/interactions?')) {
        if (url.includes('cursor=cursor-2')) {
          return Promise.resolve({
            items: [sampleActivity({ id: 'canonical-2', interactionType: 'email' })],
          })
        }
        return Promise.resolve({
          items: [sampleActivity({ id: 'canonical-1', interactionType: 'call' })],
          nextCursor: 'cursor-2',
        })
      }
      if (url.startsWith('/api/customers/activities?')) {
        const page = Number(new URL(url, 'http://localhost').searchParams.get('page'))
        legacyPagesRequested.push(page)
        return Promise.resolve({ items: [], totalPages: 5 })
      }
      return Promise.resolve({})
    })

    renderWithProviders(
      <CustomerActivitiesSection
        entityId="company-123"
        useCanonicalInteractions={false}
        addActionLabel="Log activity"
        emptyState={{ title: 'No activities logged yet', actionLabel: 'Log activity' }}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    const loadMore = await screen.findByRole('button', { name: 'Load more' })
    for (let page = 2; page <= 5; page++) {
      await act(async () => { fireEvent.click(loadMore) })
    }
    expect(legacyPagesRequested).toEqual([1, 2, 3, 4, 5])
    expect(readApiResultOrThrowMock.mock.calls.filter(([url]) => url.includes('/interactions?'))).toHaveLength(2)
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument()
  })

  describe('mark done', () => {
    const plannedActivity = sampleActivity({
      id: 'activity-1',
      interactionType: 'call',
      title: 'Follow-up call',
      status: 'planned',
      scheduledAt: '2026-04-02T09:00:00.000Z',
      occurredAt: null,
    })

    const latestOnMarkDone = () => {
      const calls = activityTimelineMock.mock.calls as unknown as Array<[{ onMarkDone?: (id: string, updatedAt?: string | null) => Promise<void> }]>
      const onMarkDone = calls[calls.length - 1]?.[0]?.onMarkDone
      if (!onMarkDone) throw new Error('[internal] ActivityTimeline rendered without onMarkDone')
      return onMarkDone
    }

    const renderSection = async (overrides: Record<string, unknown>) => {
      readApiResultOrThrowMock.mockResolvedValue({ items: [plannedActivity] })
      renderWithProviders(
        <CustomerActivitiesSection
          entityId="deal-entity-1"
          useCanonicalInteractions
          addActionLabel="Log activity"
          emptyState={{ title: 'No activities logged yet', actionLabel: 'Log activity' }}
          runGuardedMutation={(operation) => operation()}
          {...overrides}
        />,
      )
      await waitFor(() => {
        expect(readApiResultOrThrowMock).toHaveBeenCalled()
      })
    }

    it('notifies the parent after marking an activity done so sibling panels refresh', async () => {
      const runGuardedMutation = jest.fn(async (operation: () => Promise<unknown>) => operation())
      const onDataRefresh = jest.fn(async () => undefined)
      await renderSection({ runGuardedMutation, onDataRefresh })

      await act(async () => {
        await latestOnMarkDone()('activity-1')
      })

      expect(runGuardedMutation).toHaveBeenCalledTimes(1)
      expect(onDataRefresh).toHaveBeenCalledTimes(1)
      expect(runGuardedMutation.mock.invocationCallOrder[0]).toBeLessThan(onDataRefresh.mock.invocationCallOrder[0])
    })

    it('sends the version the row was loaded with', async () => {
      scopedHeadersMock.mockClear()
      await renderSection({})

      await act(async () => {
        await latestOnMarkDone()('activity-1', '2026-04-01T08:00:00.000Z')
      })

      expect(scopedHeadersMock).toHaveBeenCalledWith(
        expect.objectContaining({ 'x-om-ext-optimistic-lock-expected-updated-at': '2026-04-01T08:00:00.000Z' }),
      )
    })

    it('shows the record conflict instead of a generic error and reloads the list and its siblings', async () => {
      const conflict = new Error('[internal] conflict')
      const runGuardedMutation = jest.fn(async () => {
        throw conflict
      })
      const onDataRefresh = jest.fn(async () => undefined)
      surfaceRecordConflictMock.mockReturnValueOnce(true)
      await renderSection({ runGuardedMutation, onDataRefresh })
      readApiResultOrThrowMock.mockClear()

      await act(async () => {
        await latestOnMarkDone()('activity-1', '2026-04-01T08:00:00.000Z')
      })

      expect(surfaceRecordConflictMock).toHaveBeenCalledWith(conflict, expect.any(Function))
      expect(readApiResultOrThrowMock).toHaveBeenCalled()
      expect(onDataRefresh).toHaveBeenCalledTimes(1)
    })

    it('offers no Mark done when the section is read-only', async () => {
      await renderSection({ readOnly: true })

      const calls = activityTimelineMock.mock.calls as unknown as Array<[{ onMarkDone?: unknown }]>
      expect(calls[calls.length - 1]?.[0]?.onMarkDone).toBeUndefined()
    })

    it('does not notify the parent when marking done fails', async () => {
      const runGuardedMutation = jest.fn(async () => {
        throw new Error('[internal] complete failed')
      })
      const onDataRefresh = jest.fn()
      await renderSection({ runGuardedMutation, onDataRefresh })

      await act(async () => {
        await latestOnMarkDone()('activity-1')
      })

      expect(runGuardedMutation).toHaveBeenCalledTimes(1)
      expect(onDataRefresh).not.toHaveBeenCalled()
    })

    it.each(['standalone', 'keyed'])('refreshes %s history and counts once after a successful conflict retry', async (host) => {
      let replayOnSuccess: (() => void | Promise<void>) | undefined
      const runGuardedMutation = jest.fn(async (
        _operation: () => Promise<unknown>,
        _payload?: Record<string, unknown>,
        onSuccess?: () => void | Promise<void>,
      ) => {
        replayOnSuccess = onSuccess
        throw new Error('[internal] blocked by a mutation guard')
      })
      const onDataRefresh = jest.fn()
      function Host() {
        const [key, setKey] = React.useState(0)
        return (
          <CustomerActivitiesSection
            entityId="record-1"
            useCanonicalInteractions
            addActionLabel="Log activity"
            emptyState={{ title: 'No activities logged yet' }}
            runGuardedMutation={runGuardedMutation}
            refreshKey={host === 'keyed' ? key : undefined}
            onDataRefresh={() => {
              onDataRefresh()
              if (host === 'keyed') setKey((previous) => previous + 1)
            }}
          />
        )
      }
      readApiResultOrThrowMock.mockResolvedValue({ items: [plannedActivity] })
      renderWithProviders(<Host />)
      await waitFor(() => expect(readApiResultOrThrowMock).toHaveBeenCalledTimes(1))
      await act(async () => {
        await latestOnMarkDone()('activity-1')
      })
      expect(onDataRefresh).not.toHaveBeenCalled()
      readApiResultOrThrowMock.mockClear()

      await act(async () => {
        await replayOnSuccess?.()
      })

      expect(readApiResultOrThrowMock).toHaveBeenCalledTimes(1)
      expect(activityTimelineFiltersMock.mock.calls.at(-1)?.[0].refreshKey).toBe(1)
      expect(onDataRefresh).toHaveBeenCalledTimes(1)
    })

    it('keeps the completed state when the parent refresh fails', async () => {
      const runGuardedMutation = jest.fn(async (operation: () => Promise<unknown>) => operation())
      const onDataRefresh = jest.fn(async () => {
        throw new Error('[internal] parent reload failed')
      })
      await renderSection({ runGuardedMutation, onDataRefresh })

      await act(async () => {
        await latestOnMarkDone()('activity-1')
      })

      expect(onDataRefresh).toHaveBeenCalledTimes(1)
    })

    it('hands the guarded mutation runner to the timeline for the email summary toggle', async () => {
      const runGuardedMutation = jest.fn(async (operation: () => Promise<unknown>) => operation())
      await renderSection({ runGuardedMutation })

      await waitFor(() => {
        const timelineProps = activityTimelineMock.mock.calls.at(-1)?.[0] as { runMutation?: unknown } | undefined
        expect(timelineProps?.runMutation).toBe(runGuardedMutation)
      })
    })

    it('leaves the timeline without a runner in read-only contexts that provide none', async () => {
      await renderSection({ runGuardedMutation: undefined })

      await waitFor(() => expect(activityTimelineMock).toHaveBeenCalled())
      const timelineProps = activityTimelineMock.mock.calls.at(-1)?.[0] as { runMutation?: unknown }
      expect(timelineProps.runMutation).toBeUndefined()
    })
  })

  it('deletes an activity after confirmation with the optimistic-lock header', async () => {
    const activity = sampleActivity({
      id: 'interaction-9',
      interactionType: 'call',
      updatedAt: '2026-07-10T08:30:00.000Z',
    })
    readApiResultOrThrowMock.mockResolvedValue({ items: [activity] })
    apiCallOrThrowMock.mockResolvedValue({ ok: true })

    renderWithProviders(
      <CustomerActivitiesSection
        entityId="company-123"
        useCanonicalInteractions
        addActionLabel="Log activity"
        emptyState={{ title: 'No activities logged yet', actionLabel: 'Log activity' }}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    await waitFor(() => expect(activityTimelineMock).toHaveBeenCalled())
    const timelineProps = activityTimelineMock.mock.calls.at(-1)?.[0] as {
      onDelete?: (item: Record<string, unknown>) => Promise<void>
    }
    expect(typeof timelineProps.onDelete).toBe('function')

    readApiResultOrThrowMock.mockClear()
    await timelineProps.onDelete?.(activity)

    expect(confirmMock).toHaveBeenCalledTimes(1)
    expect(scopedHeadersMock).toHaveBeenCalledWith(
      expect.objectContaining({ 'x-om-ext-optimistic-lock-expected-updated-at': '2026-07-10T08:30:00.000Z' }),
    )
    expect(apiCallOrThrowMock).toHaveBeenCalledWith(
      '/api/customers/interactions',
      expect.objectContaining({ method: 'DELETE', body: JSON.stringify({ id: 'interaction-9' }) }),
    )
    await waitFor(() => expect(readApiResultOrThrowMock).toHaveBeenCalled())
  })

  it.each(['person', 'company'] as const)('uses the %s host key once per completion, deletion and undo', async (entityType) => {
    const activity = sampleActivity({ id: 'interaction-9', interactionType: 'call', status: 'planned' })
    readApiResultOrThrowMock.mockResolvedValue({ items: [activity] })
    apiCallOrThrowMock.mockResolvedValue({ ok: true })
    const refreshPlanned = jest.fn()
    function Host() {
      const [key, setKey] = React.useState(0)
      return (
        <ActivityLogTab
          entityId="record-1"
          entityType={entityType}
          useCanonicalInteractions
          refreshKey={key}
          plannedActivities={[]}
          onScheduleRequested={jest.fn()}
          onEditActivity={jest.fn()}
          onActivityCreated={() => {
            refreshPlanned()
            setKey((value) => value + 1)
          }}
        />
      )
    }
    renderWithProviders(<Host />)
    await waitFor(() => expect(readApiResultOrThrowMock).toHaveBeenCalledTimes(1))
    const actions = () => activityTimelineMock.mock.calls.at(-1)?.[0] as {
      onMarkDone: (id: string) => Promise<void>
      onDelete: (item: Record<string, unknown>) => Promise<void>
    }
    await act(() => actions().onMarkDone('interaction-9'))
    expect(readApiResultOrThrowMock).toHaveBeenCalledTimes(2)
    await act(() => actions().onDelete(activity))
    expect(readApiResultOrThrowMock).toHaveBeenCalledTimes(3)
    await act(async () => {
      pushOperation({
        id: 'log-1', undoToken: 'undo-1', commandId: 'customers.interactions.delete',
        actionLabel: null, resourceKind: 'customers.interaction', resourceId: 'interaction-9',
        executedAt: new Date().toISOString(),
      })
      markUndoSuccess('undo-1')
    })
    expect(readApiResultOrThrowMock).toHaveBeenCalledTimes(4)
    expect(refreshPlanned).toHaveBeenCalledTimes(3)
    expect(activityTimelineFiltersMock.mock.calls.at(-1)?.[0].refreshKey).toBe(3)
  })

  it('reloads the filter chip counts after a delete so they stop counting the removed activity (#9487)', async () => {
    const activity = sampleActivity({ id: 'interaction-9', interactionType: 'call' })
    readApiResultOrThrowMock.mockResolvedValue({ items: [activity] })
    apiCallOrThrowMock.mockResolvedValue({ ok: true })

    renderWithProviders(
      <CustomerActivitiesSection
        entityId="company-123"
        useCanonicalInteractions
        addActionLabel="Log activity"
        emptyState={{ title: 'No activities logged yet', actionLabel: 'Log activity' }}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    await waitFor(() => expect(activityTimelineMock).toHaveBeenCalled())
    const timelineProps = activityTimelineMock.mock.calls.at(-1)?.[0] as {
      onDelete?: (item: Record<string, unknown>) => Promise<void>
    }
    const countsKeyBeforeDelete = activityTimelineFiltersMock.mock.calls.at(-1)?.[0].refreshKey

    await act(async () => {
      await timelineProps.onDelete?.(activity)
    })

    await waitFor(() =>
      expect(activityTimelineFiltersMock.mock.calls.at(-1)?.[0].refreshKey).not.toBe(countsKeyBeforeDelete),
    )
  })

  it('reloads the filter chip counts when the host refresh key changes after a create', async () => {
    readApiResultOrThrowMock.mockResolvedValue({ items: [] })
    const props = {
      entityId: 'company-123',
      useCanonicalInteractions: true,
      addActionLabel: 'Log activity',
      emptyState: { title: 'No activities logged yet', actionLabel: 'Log activity' },
    }

    const { rerender } = renderWithProviders(<CustomerActivitiesSection {...props} refreshKey={0} runGuardedMutation={(operation) => operation()} />)
    await waitFor(() => expect(activityTimelineFiltersMock).toHaveBeenCalled())
    const countsKeyBeforeCreate = activityTimelineFiltersMock.mock.calls.at(-1)?.[0].refreshKey

    rerender(<CustomerActivitiesSection {...props} refreshKey={1} runGuardedMutation={(operation) => operation()} />)

    await waitFor(() =>
      expect(activityTimelineFiltersMock.mock.calls.at(-1)?.[0].refreshKey).not.toBe(countsKeyBeforeCreate),
    )
  })

  it('reloads the timeline and notifies the host when an activity delete is undone (#9488)', async () => {
    readApiResultOrThrowMock.mockResolvedValue({ items: [] })
    const onDataRefresh = jest.fn()
    act(() => {
      pushOperation({
        id: 'log-1',
        undoToken: 'undo-token-1',
        commandId: 'customers.interactions.delete',
        actionLabel: null,
        resourceKind: 'customers.interaction',
        resourceId: 'interaction-9',
        executedAt: new Date().toISOString(),
      })
    })

    renderWithProviders(
      <CustomerActivitiesSection
        entityId="company-123"
        useCanonicalInteractions
        addActionLabel="Log activity"
        emptyState={{ title: 'No activities logged yet', actionLabel: 'Log activity' }}
        onDataRefresh={onDataRefresh}
        runGuardedMutation={(operation) => operation()}
      />,
    )
    await waitFor(() => expect(readApiResultOrThrowMock).toHaveBeenCalled())
    await waitFor(() => expect(activityTimelineMock).toHaveBeenCalled())
    const countsKeyBeforeUndo = activityTimelineFiltersMock.mock.calls.at(-1)?.[0].refreshKey
    readApiResultOrThrowMock.mockClear()
    readApiResultOrThrowMock.mockResolvedValue({
      items: [sampleActivity({ id: 'interaction-9', interactionType: 'note', title: 'Restored note' })],
    })

    act(() => {
      markUndoSuccess('undo-token-1')
    })

    await waitFor(() =>
      expect(
        readApiResultOrThrowMock.mock.calls.some(([url]) => String(url).includes('/api/customers/interactions?')),
      ).toBe(true),
    )
    await waitFor(() => {
      const timelineProps = activityTimelineMock.mock.calls.at(-1)?.[0] as { activities?: Array<{ id: string }> }
      expect(timelineProps.activities?.map((item) => item.id)).toEqual(['interaction-9'])
    })
    await waitFor(() => expect(onDataRefresh).toHaveBeenCalledTimes(1))
    expect(activityTimelineFiltersMock.mock.calls.at(-1)?.[0].refreshKey).not.toBe(countsKeyBeforeUndo)
  })

  it('deletes a legacy-only activity through the activities adapter when canonical mode is off', async () => {
    readApiResultOrThrowMock.mockImplementation((url: string) => {
      if (url.startsWith('/api/customers/activities?')) {
        return Promise.resolve({
          items: [
            {
              id: 'legacy-only-7',
              activityType: 'call',
              subject: 'Historical call',
              occurredAt: '2025-01-15T09:00:00.000Z',
              createdAt: '2025-01-15T09:00:00.000Z',
              entityId: 'company-123',
            },
          ],
          totalPages: 1,
        })
      }
      return Promise.resolve({ items: [] })
    })
    apiCallOrThrowMock.mockResolvedValue({ ok: true })

    renderWithProviders(
      <CustomerActivitiesSection
        entityId="company-123"
        useCanonicalInteractions={false}
        addActionLabel="Log activity"
        emptyState={{ title: 'No activities logged yet', actionLabel: 'Log activity' }}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    type TimelineProps = {
      activities: Array<Record<string, unknown>>
      onDelete?: (item: Record<string, unknown>) => Promise<void>
    }
    const latestTimelineProps = () => activityTimelineMock.mock.calls.at(-1)?.[0] as TimelineProps
    await waitFor(() => expect(latestTimelineProps()?.activities).toHaveLength(1))
    const legacyRow = latestTimelineProps().activities[0]!
    expect(legacyRow).toMatchObject({ id: 'legacy-only-7', source: 'legacy-activity' })

    await latestTimelineProps().onDelete?.(legacyRow)

    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1)
    expect(apiCallOrThrowMock).toHaveBeenCalledWith(
      '/api/customers/activities',
      expect.objectContaining({ method: 'DELETE', body: JSON.stringify({ id: 'legacy-only-7' }) }),
    )
    expect(scopedHeadersMock).toHaveBeenLastCalledWith({})
  })

  it('does not delete when the confirmation is dismissed', async () => {
    const activity = sampleActivity({ id: 'interaction-9', interactionType: 'call' })
    readApiResultOrThrowMock.mockResolvedValue({ items: [activity] })
    confirmMock.mockResolvedValue(false)

    renderWithProviders(
      <CustomerActivitiesSection
        entityId="company-123"
        useCanonicalInteractions
        addActionLabel="Log activity"
        emptyState={{ title: 'No activities logged yet', actionLabel: 'Log activity' }}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    await waitFor(() => expect(activityTimelineMock).toHaveBeenCalled())
    const timelineProps = activityTimelineMock.mock.calls.at(-1)?.[0] as {
      onDelete?: (item: Record<string, unknown>) => Promise<void>
    }
    await timelineProps.onDelete?.(activity)

    expect(apiCallOrThrowMock).not.toHaveBeenCalled()
  })
})
