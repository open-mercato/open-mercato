/** @jest-environment jsdom */

import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { useBackendChromePolicy } from '@open-mercato/ui/backend/BackendChromeProvider'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { updateCrud } from '@open-mercato/ui/backend/utils/crud'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import ProcessDefinitionDetailPage from '../backend/processes/definitions/[id]/page'
import type { ProcessMilestone, ProcessTrigger } from '../data/validators'
import type { ProcessGoalDraft } from '../components/processKpis/ProcessGoalEditor'

jest.mock('next/navigation', () => {
  const router = { push: jest.fn() }
  return { useRouter: () => router }
})
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({ useBackendChromePolicy: jest.fn() }))
jest.mock('@open-mercato/ui/backend/DataTable', () => ({ DataTable: () => null }))
jest.mock('@open-mercato/ui/backend/injection/useAppEvent', () => ({ useAppEvent: jest.fn() }))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/conflicts', () => ({ surfaceRecordConflict: jest.fn() }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => {
  let currentHeaders: Record<string, string> = {}
  return {
    apiCall: jest.fn(),
    apiCallOrThrow: jest.fn(),
    withScopedApiRequestHeaders: jest.fn(async (headers: Record<string, string>, fn: () => Promise<unknown>) => {
      const previous = currentHeaders
      currentHeaders = { ...previous, ...headers }
      try {
        return await fn()
      } finally {
        currentHeaders = previous
      }
    }),
    __getScopedHeaders: () => ({ ...currentHeaders }),
  }
})
jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  updateCrud: jest.fn(),
}))
jest.mock('../components/processKpis/ProcessKpiPanel', () => ({
  ProcessKpiPanel: ({ goal, onEdit }: { goal: string | null; onEdit: () => void }) => (
    <div>
      <span data-testid="stored-goal">{goal ?? ''}</span>
      <button type="button" onClick={onEdit}>
        edit-goal
      </button>
    </div>
  ),
}))
jest.mock('../components/processKpis/ProcessGoalEditor', () => ({
  ProcessGoalEditor: ({
    open,
    initial,
    onSave,
  }: {
    open: boolean
    initial: ProcessGoalDraft
    onSave: (draft: ProcessGoalDraft) => void | Promise<void>
  }) => {
    const [goal, setGoal] = React.useState(initial.goal ?? '')
    React.useEffect(() => {
      if (open) setGoal(initial.goal ?? '')
    }, [open, initial])
    if (!open) return null
    return (
      <div role="dialog" aria-label="goal-editor">
        <input aria-label="goal-input" value={goal} onChange={(event) => setGoal(event.target.value)} />
        <button type="button" onClick={() => void onSave({ ...initial, goal: goal.trim() || null })}>
          save-goal
        </button>
      </div>
    )
  },
}))

const { __getScopedHeaders } = jest.requireMock('@open-mercato/ui/backend/utils/apiCall') as {
  __getScopedHeaders: () => Record<string, string>
}

const translations = 'agent_orchestrator.processDefinitions'

type StoredDefinition = {
  id: string
  name: string
  workflowMode: 'workflow'
  workflowId: string | null
  grantedFeatures: string[]
  triggers: ProcessTrigger[]
  milestones: ProcessMilestone[]
  goal: string | null
  kpis: unknown[]
  valueModel: null
  enabled: boolean
  updatedAt: string
}

type RecordedUpdate = {
  payload: Record<string, unknown>
  expectedUpdatedAt: string | undefined
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function createServerHarness(initial?: Partial<StoredDefinition>) {
  let version = 1
  const stored: StoredDefinition = {
    id: 'proc-1',
    name: 'Order intake',
    workflowMode: 'workflow',
    workflowId: null,
    grantedFeatures: [],
    triggers: [{ kind: 'schedule', cron: '0 7 * * *', timezone: 'UTC', enabled: true }],
    milestones: [{ key: 'received', label: 'Received', order: 0 }],
    goal: 'Initial goal',
    kpis: [],
    valueModel: null,
    enabled: true,
    updatedAt: '2026-12-16T10:00:01.000Z',
    ...initial,
  }
  const updates: RecordedUpdate[] = []
  let nextConflict: (() => void) | null = null
  let detailDelay: Promise<void> | null = null

  const bumpUpdatedAt = () => {
    version += 1
    stored.updatedAt = `2026-12-16T10:00:0${version}.000Z`
  }

  jest.mocked(apiCall).mockImplementation(async (path) => {
    if (path === `/api/agent_orchestrator/processes/${stored.id}`) {
      if (detailDelay) await detailDelay
      return {
        ok: true,
        status: 200,
        result: { definition: clone(stored) },
      } as Awaited<ReturnType<typeof apiCall>>
    }
    return {
      ok: true,
      status: 200,
      result: { items: [] },
    } as Awaited<ReturnType<typeof apiCall>>
  })

  jest.mocked(updateCrud).mockImplementation(async (_resource, rawPayload) => {
    const payload = rawPayload as Record<string, unknown>
    const expectedUpdatedAt = __getScopedHeaders()[OPTIMISTIC_LOCK_HEADER_NAME]
    updates.push({ payload: clone(payload), expectedUpdatedAt })

    if (nextConflict) {
      const mutate = nextConflict
      nextConflict = null
      mutate()
      bumpUpdatedAt()
      const err = Object.assign(new Error('Conflict'), {
        status: 409,
        body: {
          code: 'optimistic_lock_conflict',
          error: 'record_modified',
          expectedUpdatedAt,
          currentUpdatedAt: stored.updatedAt,
        },
      })
      throw err
    }

    if (expectedUpdatedAt !== stored.updatedAt) {
      const err = Object.assign(new Error('Stale optimistic lock'), {
        status: 409,
        body: {
          code: 'optimistic_lock_conflict',
          error: 'record_modified',
          expectedUpdatedAt,
          currentUpdatedAt: stored.updatedAt,
        },
      })
      throw err
    }

    if (payload.triggers !== undefined) stored.triggers = clone(payload.triggers as ProcessTrigger[])
    if (payload.milestones !== undefined) stored.milestones = clone(payload.milestones as ProcessMilestone[])
    if (payload.goal !== undefined) stored.goal = (payload.goal as string | null) ?? null
    bumpUpdatedAt()
    return { ok: true, status: 200, result: { ok: true, updatedAt: stored.updatedAt } } as Awaited<
      ReturnType<typeof updateCrud>
    >
  })

  return {
    stored,
    updates,
    failNextWithConflict(mutateServer: (def: StoredDefinition) => void) {
      nextConflict = () => mutateServer(stored)
    },
    setDetailDelay(promise: Promise<void> | null) {
      detailDelay = promise
    },
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(useBackendChromePolicy).mockReturnValue({
    state: 'ready',
    features: ['agent_orchestrator.processes.view', 'agent_orchestrator.processes.manage'],
  })
  jest.mocked(surfaceRecordConflict).mockImplementation((err) => {
    return Boolean(err && typeof err === 'object' && (err as { status?: number }).status === 409)
  })
})

describe('ProcessDefinitionDetailPage section draft isolation', () => {
  it('preserves unsaved milestone edits when saving triggers and persists them with the fresh updatedAt', async () => {
    const server = createServerHarness()
    renderWithProviders(<ProcessDefinitionDetailPage params={{ id: server.stored.id }} />)

    await screen.findByRole('heading', { name: server.stored.name })

    // Edit milestone without saving
    fireEvent.click(screen.getByRole('button', { name: `${translations}.milestones.add` }))
    const milestoneInputs = screen.getAllByPlaceholderText(`${translations}.milestones.labelPlaceholder`)
    fireEvent.change(milestoneInputs[1], { target: { value: 'Shipped' } })
    expect(screen.getByDisplayValue('Shipped')).toBeTruthy()

    // Edit trigger and save ONLY triggers
    const cronInput = screen.getByDisplayValue('0 7 * * *')
    fireEvent.change(cronInput, { target: { value: '15 9 * * *' } })
    fireEvent.click(screen.getByRole('button', { name: `${translations}.triggers.save` }))

    await waitFor(() => expect(flash).toHaveBeenCalledWith(`${translations}.triggers.saved`, 'success'))

    // Saved trigger shows stored value AND unsaved milestone edit is still in the editor
    expect(screen.getByDisplayValue('15 9 * * *')).toBeTruthy()
    expect(screen.getByDisplayValue('Shipped')).toBeTruthy()

    // Now save milestones: uses refreshed updatedAt (no 409) and persists the unsaved milestone
    fireEvent.click(screen.getByRole('button', { name: `${translations}.milestones.save` }))
    await waitFor(() => expect(flash).toHaveBeenCalledWith(`${translations}.milestones.saved`, 'success'))

    expect(server.updates).toHaveLength(2)
    expect(server.updates[0].expectedUpdatedAt).toBe('2026-12-16T10:00:01.000Z')
    expect(server.updates[1].expectedUpdatedAt).toBe('2026-12-16T10:00:02.000Z')
    expect(server.stored.milestones.map((milestone) => milestone.label)).toEqual(['Received', 'Shipped'])
    expect(surfaceRecordConflict).not.toHaveBeenCalled()
    expect(withScopedApiRequestHeaders).toHaveBeenCalledTimes(2)
  })

  it('preserves unsaved trigger edits when saving milestones and persists them with the fresh updatedAt', async () => {
    const server = createServerHarness()
    renderWithProviders(<ProcessDefinitionDetailPage params={{ id: server.stored.id }} />)

    await screen.findByRole('heading', { name: server.stored.name })

    // Edit trigger without saving
    fireEvent.change(screen.getByDisplayValue('0 7 * * *'), { target: { value: '30 8 * * *' } })

    // Edit milestone and save ONLY milestones
    fireEvent.change(screen.getByDisplayValue('Received'), { target: { value: 'Intake done' } })
    fireEvent.click(screen.getByRole('button', { name: `${translations}.milestones.save` }))

    await waitFor(() => expect(flash).toHaveBeenCalledWith(`${translations}.milestones.saved`, 'success'))

    // Unsaved trigger edit stays in place; milestone shows stored value
    expect(screen.getByDisplayValue('30 8 * * *')).toBeTruthy()
    expect(screen.getByDisplayValue('Intake done')).toBeTruthy()

    // Now save triggers with fresh updatedAt
    fireEvent.click(screen.getByRole('button', { name: `${translations}.triggers.save` }))
    await waitFor(() => expect(flash).toHaveBeenCalledWith(`${translations}.triggers.saved`, 'success'))

    expect(server.updates).toHaveLength(2)
    expect(server.updates[0].expectedUpdatedAt).toBe('2026-12-16T10:00:01.000Z')
    expect(server.updates[1].expectedUpdatedAt).toBe('2026-12-16T10:00:02.000Z')
    expect(server.stored.triggers[0]).toMatchObject({ kind: 'schedule', cron: '30 8 * * *' })
    expect(surfaceRecordConflict).not.toHaveBeenCalled()
  })

  it('preserves both trigger and milestone drafts when saving Goal & KPIs', async () => {
    const server = createServerHarness()
    renderWithProviders(<ProcessDefinitionDetailPage params={{ id: server.stored.id }} />)

    await screen.findByRole('heading', { name: server.stored.name })

    // Edit both triggers and milestones without saving
    fireEvent.change(screen.getByDisplayValue('0 7 * * *'), { target: { value: '0 12 * * *' } })
    fireEvent.change(screen.getByDisplayValue('Received'), { target: { value: 'Verified' } })

    // Edit and save Goal & KPIs
    fireEvent.click(screen.getByRole('button', { name: 'edit-goal' }))
    fireEvent.change(screen.getByLabelText('goal-input'), { target: { value: 'Reduce turnaround time' } })
    fireEvent.click(screen.getByRole('button', { name: 'save-goal' }))

    await waitFor(() => expect(flash).toHaveBeenCalledWith('agent_orchestrator.kpi.flash.saved', 'success'))

    expect(screen.getByTestId('stored-goal').textContent).toBe('Reduce turnaround time')
    expect(screen.getByDisplayValue('0 12 * * *')).toBeTruthy()
    expect(screen.getByDisplayValue('Verified')).toBeTruthy()

    // Saving triggers next uses the updatedAt from the goal save and keeps the milestone draft
    fireEvent.click(screen.getByRole('button', { name: `${translations}.triggers.save` }))
    await waitFor(() => expect(flash).toHaveBeenCalledWith(`${translations}.triggers.saved`, 'success'))
    expect(screen.getByDisplayValue('Verified')).toBeTruthy()

    // Saving milestones next uses the updatedAt from the trigger save
    fireEvent.click(screen.getByRole('button', { name: `${translations}.milestones.save` }))
    await waitFor(() => expect(flash).toHaveBeenCalledWith(`${translations}.milestones.saved`, 'success'))

    expect(server.updates.map((update) => update.expectedUpdatedAt)).toEqual([
      '2026-12-16T10:00:01.000Z',
      '2026-12-16T10:00:02.000Z',
      '2026-12-16T10:00:03.000Z',
    ])
    expect(server.stored.goal).toBe('Reduce turnaround time')
    expect(server.stored.triggers[0]).toMatchObject({ kind: 'schedule', cron: '0 12 * * *' })
    expect(server.stored.milestones[0]).toMatchObject({ label: 'Verified' })
  })

  it('waits for reloaded detail before flashing saved so an immediate next save uses fresh updatedAt', async () => {
    const server = createServerHarness()
    renderWithProviders(<ProcessDefinitionDetailPage params={{ id: server.stored.id }} />)

    await screen.findByRole('heading', { name: server.stored.name })

    fireEvent.change(screen.getByDisplayValue('Received'), { target: { value: 'Packed' } })

    let releaseReload!: () => void
    server.setDetailDelay(
      new Promise<void>((resolve) => {
        releaseReload = resolve
      }),
    )

    fireEvent.click(screen.getByRole('button', { name: `${translations}.triggers.save` }))

    await waitFor(() => expect(server.updates).toHaveLength(1))
    // Detail reload has not resolved yet, so the saved flash must not have fired yet
    expect(flash).not.toHaveBeenCalledWith(`${translations}.triggers.saved`, 'success')

    server.setDetailDelay(null)
    releaseReload()

    await waitFor(() => expect(flash).toHaveBeenCalledWith(`${translations}.triggers.saved`, 'success'))

    // Clicking Save milestones immediately after the toast appears uses the already-refreshed updatedAt
    fireEvent.click(screen.getByRole('button', { name: `${translations}.milestones.save` }))
    await waitFor(() => expect(flash).toHaveBeenCalledWith(`${translations}.milestones.saved`, 'success'))
    expect(server.updates[1].expectedUpdatedAt).toBe('2026-12-16T10:00:02.000Z')
    expect(server.stored.milestones[0]).toMatchObject({ label: 'Packed' })
  })

  it('refreshes untouched milestones after a trigger conflict and preserves concurrent additions on save', async () => {
    const server = createServerHarness()
    renderWithProviders(<ProcessDefinitionDetailPage params={{ id: server.stored.id }} />)

    fireEvent.change(await screen.findByDisplayValue('0 7 * * *'), { target: { value: '0 10 * * *' } })
    server.failNextWithConflict((definition) => {
      definition.milestones.push({ key: 'packed', label: 'Packed', order: 1 })
    })
    fireEvent.click(screen.getByRole('button', { name: `${translations}.triggers.save` }))

    await screen.findByDisplayValue('Packed')
    fireEvent.change(screen.getByDisplayValue('Received'), { target: { value: 'Checked in' } })
    fireEvent.click(screen.getByRole('button', { name: `${translations}.milestones.save` }))
    await waitFor(() => expect(flash).toHaveBeenCalledWith(`${translations}.milestones.saved`, 'success'))
    expect(server.stored.milestones.map((milestone) => milestone.label)).toEqual(['Checked in', 'Packed'])
  })

  it('on 409 conflict resets only the conflicting section draft and preserves unsaved edits in other sections', async () => {
    const server = createServerHarness()
    renderWithProviders(<ProcessDefinitionDetailPage params={{ id: server.stored.id }} />)

    await screen.findByRole('heading', { name: server.stored.name })

    // Edit both sections
    fireEvent.change(screen.getByDisplayValue('0 7 * * *'), { target: { value: '0 10 * * *' } })
    fireEvent.change(screen.getByDisplayValue('Received'), { target: { value: 'Local milestone edit' } })

    // Trigger save conflicts with another user's update
    server.failNextWithConflict((def) => {
      def.triggers = [{ kind: 'schedule', cron: '45 6 * * *', timezone: 'UTC', enabled: true }]
      def.milestones = [{ key: 'received', label: 'Server milestone', order: 0 }]
    })

    fireEvent.click(screen.getByRole('button', { name: `${translations}.triggers.save` }))

    // Trigger draft resets to the server value; unsaved milestone draft survives
    await waitFor(() => expect(screen.getByDisplayValue('45 6 * * *')).toBeTruthy())
    expect(screen.getByDisplayValue('Local milestone edit')).toBeTruthy()
    expect(surfaceRecordConflict).toHaveBeenCalledTimes(1)

    // Milestone conflict resets only milestones and preserves an unsaved trigger edit
    fireEvent.change(screen.getByDisplayValue('45 6 * * *'), { target: { value: '5 11 * * *' } })
    server.failNextWithConflict((def) => {
      def.triggers = [{ kind: 'schedule', cron: '10 5 * * *', timezone: 'UTC', enabled: true }]
      def.milestones = [{ key: 'received', label: 'Server milestone v2', order: 0 }]
    })

    fireEvent.click(screen.getByRole('button', { name: `${translations}.milestones.save` }))

    await waitFor(() => expect(screen.getByDisplayValue('Server milestone v2')).toBeTruthy())
    expect(screen.getByDisplayValue('5 11 * * *')).toBeTruthy()
    expect(surfaceRecordConflict).toHaveBeenCalledTimes(2)

    // Goal conflict keeps both trigger and milestone drafts intact and refreshes goal editor
    fireEvent.change(screen.getByDisplayValue('Server milestone v2'), { target: { value: 'Milestone v3 draft' } })
    fireEvent.click(screen.getByRole('button', { name: 'edit-goal' }))
    fireEvent.change(screen.getByLabelText('goal-input'), { target: { value: 'Unsaved goal' } })
    server.failNextWithConflict((def) => {
      def.goal = 'Server goal'
      def.triggers = [{ kind: 'schedule', cron: '0 1 * * *', timezone: 'UTC', enabled: true }]
      def.milestones = [{ key: 'received', label: 'Server milestone v3', order: 0 }]
    })

    fireEvent.click(screen.getByRole('button', { name: 'save-goal' }))

    await waitFor(() => expect((screen.getByLabelText('goal-input') as HTMLInputElement).value).toBe('Server goal'))
    expect(screen.getByDisplayValue('5 11 * * *')).toBeTruthy()
    expect(screen.getByDisplayValue('Milestone v3 draft')).toBeTruthy()
    expect(surfaceRecordConflict).toHaveBeenCalledTimes(3)
  })
})
