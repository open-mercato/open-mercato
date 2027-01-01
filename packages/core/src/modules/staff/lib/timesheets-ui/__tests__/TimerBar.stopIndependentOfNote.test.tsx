/**
 * @jest-environment jsdom
 */
// Stop must always stop the running timer (#8236). Saving an edited note is a
// separate write: when it fails or is blocked, the timer still stops, the typed
// text stays in the field, and the user is told the note was not saved.
import * as React from 'react'
import { OPTIMISTIC_LOCK_HEADER_NAME, OPTIMISTIC_LOCK_RESPONSE_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { dismissRecordConflict, surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'

type MockTimerState = {
  running: boolean
  entryId: string | null
  startedAt: string | null
  projectId: string | null
  notes: string | null
  updatedAt: string | null
}

const IDLE_TIMER: MockTimerState = {
  running: false,
  entryId: null,
  startedAt: null,
  projectId: null,
  notes: null,
  updatedAt: null,
}

const mockTimerStore = {
  state: { ...IDLE_TIMER } as MockTimerState,
  listeners: new Set<() => void>(),
  set(next: Partial<MockTimerState>) {
    mockTimerStore.state = { ...mockTimerStore.state, ...next }
    mockTimerStore.listeners.forEach((listener) => listener())
  },
  subscribe(listener: () => void) {
    mockTimerStore.listeners.add(listener)
    return () => {
      mockTimerStore.listeners.delete(listener)
    }
  },
}

type MutationInput = {
  operation: () => Promise<unknown>
  context: Record<string, unknown>
}

const mockRefresh = jest.fn(async () => mockTimerStore.state)
const mockRunMutation = jest.fn(async ({ operation }: MutationInput) => operation())

jest.mock('../useActiveTimesheetTimer', () => {
  const ReactActual = jest.requireActual('react') as typeof React
  return {
    useActiveTimesheetTimer: () => {
      const state = ReactActual.useSyncExternalStore(
        mockTimerStore.subscribe,
        () => mockTimerStore.state,
      )
      return {
        staffMemberId: 'staff-1',
        ...state,
        projectName: null,
        projectColor: null,
        isLoading: false,
        isFetching: false,
        error: null,
        refresh: mockRefresh,
      }
    },
  }
})

jest.mock('../useTimesheetPreference', () => ({
  useTimesheetPreference: () => ({
    lastProjectId: 'p-1',
    updatedAt: null,
    isLoading: false,
    isFetching: false,
    error: null,
    save: jest.fn().mockResolvedValue(undefined),
  }),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (_key: string, fallback?: string) => fallback ?? _key
  return { useT: () => translate }
})

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: mockRunMutation,
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: jest.fn(() => false),
  dismissRecordConflict: jest.fn(),
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  apiCallOrThrow: jest.fn(),
  withScopedApiRequestHeaders: jest.fn((_headers: Record<string, string>, run: () => unknown) => run()),
}))
jest.mock('../startTimer', () => ({ startTimerEntry: jest.fn() }))

import { TimerBar } from '../TimerBar'

const PROJECTS = [{ id: 'p-1', name: 'Apollo', code: 'AP', color: null }]
const NOTES_URL = '/api/staff/timesheets/time-entries'

const apiCallOrThrowMock = apiCallOrThrow as jest.Mock
const flashMock = flash as jest.Mock
const surfaceRecordConflictMock = surfaceRecordConflict as jest.Mock
const dismissRecordConflictMock = dismissRecordConflict as jest.Mock

function renderTimerBar(onTimerStopped: () => void = jest.fn()) {
  return render(<TimerBar projects={PROJECTS} staffMemberId="staff-1" onTimerStopped={onTimerStopped} />)
}

function noteInput(): HTMLInputElement {
  return screen.getByPlaceholderText('What are you working on?') as HTMLInputElement
}

function notesPutCalls() {
  return apiCallOrThrowMock.mock.calls.filter(
    ([url, init]) => url === NOTES_URL && (init as { method?: string } | undefined)?.method === 'PUT',
  )
}

function stopCalls() {
  return apiCallOrThrowMock.mock.calls.filter(([url]) => String(url).endsWith('/timer-stop'))
}

function stopTimerOnServer() {
  act(() => mockTimerStore.set({ ...IDLE_TIMER }))
}

beforeEach(() => {
  jest.clearAllMocks()
  mockTimerStore.state = {
    running: true,
    entryId: 'entry-1',
    startedAt: new Date().toISOString(),
    projectId: 'p-1',
    notes: 'Build task',
    updatedAt: '2026-01-01T08:00:00.000Z',
  }
  mockRunMutation.mockImplementation(async ({ operation }: MutationInput) => operation())
  mockRefresh.mockImplementation(async () => mockTimerStore.state)
  surfaceRecordConflictMock.mockReturnValue(false)
})

describe('TimerBar — Stop does not depend on the note save', () => {
  it.each(['Stop-owned', 'queued after blur'] as const)(
    'keeps and warns about edits made during the final %s note PUT',
    async (savePath) => {
      const onTimerStopped = jest.fn()
      const resolveNoteSaves: Array<() => void> = []
      let savedNote = 'Build task'
      mockRefresh.mockImplementation(async () => ({
        ...mockTimerStore.state,
        notes: savedNote,
        updatedAt: '2026-01-01T08:05:00.000Z',
      }))
      apiCallOrThrowMock.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
        if (url === NOTES_URL && init?.method === 'PUT') {
          const payload = JSON.parse(init.body ?? '{}') as { notes: string }
          return new Promise((resolve) => {
            resolveNoteSaves.push(() => {
              savedNote = payload.notes
              resolve({ ok: true, result: { ok: true } })
            })
          })
        }
        if (String(url).endsWith('/timer-stop')) stopTimerOnServer()
        return Promise.resolve({ ok: true, result: { ok: true } })
      })

      renderTimerBar(onTimerStopped)
      if (savePath === 'queued after blur') {
        fireEvent.change(noteInput(), { target: { value: 'Blur snapshot' } })
        fireEvent.blur(noteInput())
        await waitFor(() => expect(notesPutCalls()).toHaveLength(1))
      }
      fireEvent.change(noteInput(), { target: { value: 'Final save snapshot' } })
      fireEvent.click(screen.getByRole('button', { name: 'Stop timer' }))

      if (savePath === 'queued after blur') {
        await act(async () => resolveNoteSaves[0]())
      }
      const expectedWrites = savePath === 'queued after blur' ? 2 : 1
      await waitFor(() => expect(notesPutCalls()).toHaveLength(expectedWrites))
      expect(stopCalls()).toHaveLength(0)
      expect(noteInput()).toBeEnabled()
      fireEvent.change(noteInput(), { target: { value: 'Typed during final save' } })
      await act(async () => resolveNoteSaves[expectedWrites - 1]())

      await waitFor(() => expect(onTimerStopped).toHaveBeenCalledTimes(1))
      expect(stopCalls()).toHaveLength(1)
      expect(notesPutCalls()).toHaveLength(expectedWrites)
      expect(savedNote).toBe('Final save snapshot')
      expect(noteInput()).toHaveValue('Typed during final save')
      expect(screen.getByRole('button', { name: 'Start timer' })).toBeEnabled()
      expect(flashMock).toHaveBeenCalledWith(expect.stringContaining('Timer stopped, but'), 'warning')
      expect(flashMock).not.toHaveBeenCalledWith(expect.anything(), 'error')
      expect(surfaceRecordConflictMock).not.toHaveBeenCalled()
    },
  )

  it('stops the timer when the note save fails, keeps the typed text and says the note was not saved', async () => {
    const onTimerStopped = jest.fn()
    apiCallOrThrowMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (url === NOTES_URL && init?.method === 'PUT') throw new Error('network down')
      if (String(url).endsWith('/timer-stop')) stopTimerOnServer()
      return { ok: true, result: { ok: true } }
    })

    renderTimerBar(onTimerStopped)
    await waitFor(() => expect(noteInput()).toHaveValue('Build task'))

    fireEvent.change(noteInput(), { target: { value: 'Unsaved follow-up' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Stop timer' }))
    })

    await waitFor(() => expect(stopCalls()).toHaveLength(1))
    await waitFor(() => expect(onTimerStopped).toHaveBeenCalledTimes(1))
    expect(notesPutCalls()).toHaveLength(1)
    expect(noteInput()).toHaveValue('Unsaved follow-up')
    expect(flashMock).toHaveBeenCalledWith(expect.stringContaining('Timer stopped, but'), 'warning')
    expect(flashMock).not.toHaveBeenCalledWith(expect.anything(), 'error')
  })

  it('stops the timer when a guarded-mutation widget blocks the note save', async () => {
    mockRunMutation.mockImplementation(async ({ operation, context }: MutationInput) => {
      if (context.action === 'timer-notes') throw new Error('Record conflict detected')
      return operation()
    })
    apiCallOrThrowMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/timer-stop')) stopTimerOnServer()
      return { ok: true, result: { ok: true } }
    })

    renderTimerBar()
    await waitFor(() => expect(noteInput()).toHaveValue('Build task'))

    fireEvent.change(noteInput(), { target: { value: 'Edited in window X again' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Stop timer' }))
    })

    await waitFor(() => expect(stopCalls()).toHaveLength(1))
    expect(noteInput()).toHaveValue('Edited in window X again')
    expect(flashMock).toHaveBeenCalledWith(expect.stringContaining('Timer stopped, but'), 'warning')
  })

  it('stops the timer after a note conflict and clears the conflict bar the note save raised', async () => {
    const conflict = Object.assign(new Error('conflict'), { status: 409, body: { code: 'optimistic_lock_conflict' } })
    const refreshedVersion = '2026-01-01T08:02:00.000Z'
    mockRefresh.mockImplementation(async () => ({ ...mockTimerStore.state, updatedAt: refreshedVersion }))
    surfaceRecordConflictMock.mockReturnValue(true)
    apiCallOrThrowMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (url === NOTES_URL && init?.method === 'PUT') throw conflict
      if (String(url).endsWith('/timer-stop')) stopTimerOnServer()
      return { ok: true, result: { ok: true } }
    })

    renderTimerBar()
    await waitFor(() => expect(noteInput()).toHaveValue('Build task'))

    fireEvent.change(noteInput(), { target: { value: 'Stale draft' } })
    await act(async () => {
      fireEvent.keyDown(noteInput(), { key: 'Enter' })
    })
    await waitFor(() => expect(surfaceRecordConflictMock).toHaveBeenCalledTimes(1))

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Stop timer' }))
    })

    await waitFor(() => expect(stopCalls()).toHaveLength(1))
    const scoped = jest.requireMock('@open-mercato/ui/backend/utils/apiCall').withScopedApiRequestHeaders as jest.Mock
    expect(JSON.stringify(scoped.mock.calls.at(-1)?.[0])).toContain(refreshedVersion)
    expect(dismissRecordConflictMock).toHaveBeenCalled()
    expect(noteInput()).toHaveValue('Stale draft')
    expect(flashMock).toHaveBeenCalledWith(expect.stringContaining('Timer stopped, but'), 'warning')
  })

  it('clears the conflict bar a note conflict raised while stopping', async () => {
    const conflict = Object.assign(new Error('conflict'), { status: 409, body: { code: 'optimistic_lock_conflict' } })
    apiCallOrThrowMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (url === NOTES_URL && init?.method === 'PUT') throw conflict
      if (String(url).endsWith('/timer-stop')) stopTimerOnServer()
      return { ok: true, result: { ok: true } }
    })

    renderTimerBar()
    await waitFor(() => expect(noteInput()).toHaveValue('Build task'))

    fireEvent.change(noteInput(), { target: { value: 'Stale draft' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Stop timer' }))
    })

    await waitFor(() => expect(stopCalls()).toHaveLength(1))
    expect(surfaceRecordConflictMock).not.toHaveBeenCalled()
    expect(dismissRecordConflictMock).toHaveBeenCalled()
  })

  it('surfaces a note failure that happens while stopping only once, as the stop warning', async () => {
    let rejectNoteSave: (error: unknown) => void = () => undefined
    apiCallOrThrowMock.mockImplementation((url: string, init?: { method?: string }) => {
      if (url === NOTES_URL && init?.method === 'PUT') {
        return new Promise((_resolve, reject) => {
          rejectNoteSave = reject
        })
      }
      if (String(url).endsWith('/timer-stop')) stopTimerOnServer()
      return Promise.resolve({ ok: true, result: { ok: true } })
    })

    renderTimerBar()
    await waitFor(() => expect(noteInput()).toHaveValue('Build task'))

    fireEvent.change(noteInput(), { target: { value: 'Typed then stopped' } })
    fireEvent.blur(noteInput())
    await waitFor(() => expect(notesPutCalls()).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: 'Stop timer' }))
    await act(async () => {
      rejectNoteSave(new Error('network down'))
    })

    await waitFor(() => expect(stopCalls()).toHaveLength(1))
    expect(notesPutCalls()).toHaveLength(1)
    expect(flashMock).toHaveBeenCalledTimes(1)
    expect(flashMock).toHaveBeenCalledWith(expect.stringContaining('Timer stopped, but'), 'warning')
  })

  it('still reports a stop that fails, and keeps the timer and the typed text', async () => {
    apiCallOrThrowMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (url === NOTES_URL && init?.method === 'PUT') throw new Error('network down')
      if (String(url).endsWith('/timer-stop')) throw new Error('stop failed')
      return { ok: true, result: { ok: true } }
    })

    renderTimerBar()
    await waitFor(() => expect(noteInput()).toHaveValue('Build task'))

    fireEvent.change(noteInput(), { target: { value: 'Unsaved follow-up' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Stop timer' }))
    })

    await waitFor(() => expect(flashMock).toHaveBeenCalledWith('Failed to stop timer', 'error'))
    expect(screen.getByRole('button', { name: 'Stop timer' })).toBeTruthy()
    expect(noteInput()).toHaveValue('Unsaved follow-up')
  })
})

describe('TimerBar — Stop does not wait for the read that follows a saved note', () => {
  const STALLED_READ_BOUND_MS = 12_000

  function stallEveryRefresh() {
    mockRefresh.mockImplementation(() => new Promise<MockTimerState>(() => undefined))
  }

  function respondOk() {
    apiCallOrThrowMock.mockImplementation(async () => ({ ok: true, result: { ok: true } }))
  }

  afterEach(() => {
    jest.useRealTimers()
  })

  it('sends timer-stop when the refresh after a saved note never settles, and does not report the note as unsaved', async () => {
    jest.useFakeTimers()
    stallEveryRefresh()
    respondOk()
    const onTimerStopped = jest.fn()

    renderTimerBar(onTimerStopped)
    await waitFor(() => expect(noteInput()).toHaveValue('Build task'))

    fireEvent.change(noteInput(), { target: { value: 'Build task, reviewed' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Stop timer' }))
    })

    await waitFor(() => expect(stopCalls()).toHaveLength(1))
    expect(notesPutCalls()).toHaveLength(1)
    expect(JSON.parse(String((notesPutCalls()[0][1] as { body?: string }).body))).toEqual({
      id: 'entry-1',
      notes: 'Build task, reviewed',
    })
    expect(stopCalls()[0][0]).toBe('/api/staff/timesheets/time-entries/entry-1/timer-stop')
    expect(flashMock).not.toHaveBeenCalledWith(expect.stringContaining('Timer stopped, but'), 'warning')
    expect(noteInput()).toHaveValue('')

    await act(async () => {
      jest.advanceTimersByTime(STALLED_READ_BOUND_MS)
    })

    await waitFor(() => expect(onTimerStopped).toHaveBeenCalledTimes(1))
    expect(noteInput()).not.toBeDisabled()
    expect(screen.getByRole('button', { name: 'Stop timer' })).not.toBeDisabled()
    expect(flashMock).not.toHaveBeenCalled()
  })

  it('uses the saved note version for an immediate stop while the timer refresh is pending', async () => {
    jest.useFakeTimers()
    stallEveryRefresh()
    const savedVersion = '2026-01-01T08:03:00.000Z'
    apiCallOrThrowMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (url === NOTES_URL && init?.method === 'PUT') {
        return {
          ok: true,
          result: { ok: true },
          response: { headers: new Headers({ [OPTIMISTIC_LOCK_RESPONSE_HEADER_NAME]: savedVersion }) },
        }
      }
      return { ok: true, result: { ok: true } }
    })

    renderTimerBar()
    await waitFor(() => expect(noteInput()).toHaveValue('Build task'))
    fireEvent.change(noteInput(), { target: { value: 'Last edit in window X' } })
    await act(async () => {
      fireEvent.keyDown(noteInput(), { key: 'Enter' })
    })
    await waitFor(() => expect(mockRefresh).toHaveBeenCalledTimes(1))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Stop timer' }))
    })

    expect(notesPutCalls()).toHaveLength(1)
    expect(stopCalls()).toHaveLength(1)
    const scoped = jest.requireMock('@open-mercato/ui/backend/utils/apiCall').withScopedApiRequestHeaders as jest.Mock
    expect(scoped.mock.calls.at(-1)?.[0]).toEqual({ [OPTIMISTIC_LOCK_HEADER_NAME]: savedVersion })
    await act(async () => {
      jest.advanceTimersByTime(STALLED_READ_BOUND_MS)
    })
  })

  it('sends timer-stop after a blur save whose refresh is still pending', async () => {
    jest.useFakeTimers()
    stallEveryRefresh()
    respondOk()

    renderTimerBar()
    await waitFor(() => expect(noteInput()).toHaveValue('Build task'))

    fireEvent.change(noteInput(), { target: { value: 'Typed, then blurred' } })
    await act(async () => {
      fireEvent.blur(noteInput())
    })
    await waitFor(() => expect(mockRefresh).toHaveBeenCalledTimes(1))
    expect(notesPutCalls()).toHaveLength(1)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Stop timer' }))
    })

    await waitFor(() => expect(stopCalls()).toHaveLength(1))
    expect(notesPutCalls()).toHaveLength(1)
    expect(flashMock).not.toHaveBeenCalledWith(expect.stringContaining('Timer stopped, but'), 'warning')

    await act(async () => {
      jest.advanceTimersByTime(STALLED_READ_BOUND_MS)
    })
    await waitFor(() => expect(noteInput()).not.toBeDisabled())
  })

  async function saveThenLetTheVersionReadTimeOut() {
    renderTimerBar(onTimerStoppedForTimeouts)
    await waitFor(() => expect(noteInput()).toHaveValue('Build task'))

    fireEvent.change(noteInput(), { target: { value: 'First edit' } })
    await act(async () => {
      fireEvent.keyDown(noteInput(), { key: 'Enter' })
    })
    await waitFor(() => expect(notesPutCalls()).toHaveLength(1))
    await waitFor(() => expect(mockRefresh).toHaveBeenCalledTimes(1))
    await act(async () => {
      jest.advanceTimersByTime(STALLED_READ_BOUND_MS)
    })
    fireEvent.change(noteInput(), { target: { value: 'First edit, then more' } })
  }

  const onTimerStoppedForTimeouts = jest.fn()

  it('does not send a stale-version save when the read confirming its own save times out twice, and retries once a read lands (#9079)', async () => {
    jest.useFakeTimers()
    stallEveryRefresh()
    respondOk()
    const withScopedApiRequestHeadersMock = jest.requireMock('@open-mercato/ui/backend/utils/apiCall')
      .withScopedApiRequestHeaders as jest.Mock

    await saveThenLetTheVersionReadTimeOut()
    await act(async () => {
      fireEvent.keyDown(noteInput(), { key: 'Enter' })
    })
    await waitFor(() => expect(mockRefresh).toHaveBeenCalledTimes(2))
    await act(async () => {
      jest.advanceTimersByTime(STALLED_READ_BOUND_MS)
    })

    await waitFor(() => expect(flashMock).toHaveBeenCalledWith(expect.stringContaining('Could not save the timer note'), 'error'))
    expect(notesPutCalls()).toHaveLength(1)
    expect(surfaceRecordConflictMock).not.toHaveBeenCalled()
    expect(noteInput()).toHaveValue('First edit, then more')

    const savedVersion = '2026-01-01T08:05:00.000Z'
    mockRefresh.mockImplementation(async () => ({ ...mockTimerStore.state, notes: 'First edit', updatedAt: savedVersion }))
    withScopedApiRequestHeadersMock.mockClear()
    await act(async () => {
      fireEvent.keyDown(noteInput(), { key: 'Enter' })
    })

    await waitFor(() => expect(notesPutCalls()).toHaveLength(2))
    expect(JSON.parse(String((notesPutCalls()[1][1] as { body: string }).body))).toEqual({
      id: 'entry-1',
      notes: 'First edit, then more',
    })
    expect(JSON.stringify(withScopedApiRequestHeadersMock.mock.calls[0][0])).toContain(savedVersion)
    expect(surfaceRecordConflictMock).not.toHaveBeenCalled()
  })

  it('still stops the timer when the note version cannot be confirmed, keeping the unsaved text (#9079)', async () => {
    jest.useFakeTimers()
    stallEveryRefresh()
    respondOk()

    await saveThenLetTheVersionReadTimeOut()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Stop timer' }))
    })
    await waitFor(() => expect(mockRefresh).toHaveBeenCalledTimes(2))
    await act(async () => {
      jest.advanceTimersByTime(STALLED_READ_BOUND_MS)
    })

    await waitFor(() => expect(stopCalls()).toHaveLength(1))
    expect(notesPutCalls()).toHaveLength(1)
    expect(surfaceRecordConflictMock).not.toHaveBeenCalled()
    expect(flashMock).toHaveBeenCalledWith(expect.stringContaining('Timer stopped, but'), 'warning')
    expect(noteInput()).toHaveValue('First edit, then more')
  })

  it('keeps the note field editable while the version refresh runs, and saves text typed meanwhile on the new version (#9079)', async () => {
    let resolveRefresh: (state: MockTimerState) => void = () => undefined
    mockRefresh.mockImplementation(
      () =>
        new Promise<MockTimerState>((resolve) => {
          resolveRefresh = resolve
        }),
    )
    respondOk()

    renderTimerBar()
    await waitFor(() => expect(noteInput()).toHaveValue('Build task'))

    noteInput().focus()
    fireEvent.change(noteInput(), { target: { value: 'A' } })
    await act(async () => {
      fireEvent.keyDown(noteInput(), { key: 'Enter' })
    })
    await waitFor(() => expect(mockRefresh).toHaveBeenCalledTimes(1))
    expect(noteInput()).not.toBeDisabled()
    expect(document.activeElement).toBe(noteInput())

    const withScopedApiRequestHeadersMock = jest.requireMock('@open-mercato/ui/backend/utils/apiCall')
      .withScopedApiRequestHeaders as jest.Mock
    withScopedApiRequestHeadersMock.mockClear()
    fireEvent.change(noteInput(), { target: { value: 'AB' } })
    await act(async () => {
      fireEvent.keyDown(noteInput(), { key: 'Enter' })
    })
    expect(noteInput()).toHaveValue('AB')
    expect(notesPutCalls()).toHaveLength(1)

    await act(async () => {
      mockTimerStore.set({ notes: 'A', updatedAt: '2026-01-01T08:05:00.000Z' })
      resolveRefresh(mockTimerStore.state)
    })
    await waitFor(() => expect(notesPutCalls()).toHaveLength(2))
    expect(JSON.parse(String((notesPutCalls()[1][1] as { body: string }).body))).toEqual({ id: 'entry-1', notes: 'AB' })
    expect(JSON.stringify(withScopedApiRequestHeadersMock.mock.calls[0][0])).toContain('2026-01-01T08:05:00.000Z')
    expect(noteInput()).toHaveValue('AB')
  })
})

describe('TimerBar — guarded writes do not open a record-lock editing session', () => {
  it('sends start, note and stop writes without a record-lock resource', async () => {
    apiCallOrThrowMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/timer-stop')) stopTimerOnServer()
      return { ok: true, result: { ok: true } }
    })

    renderTimerBar()
    await waitFor(() => expect(noteInput()).toHaveValue('Build task'))

    fireEvent.change(noteInput(), { target: { value: 'Build task, reviewed' } })
    await act(async () => {
      fireEvent.keyDown(noteInput(), { key: 'Enter' })
    })
    await waitFor(() => expect(notesPutCalls()).toHaveLength(1))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Stop timer' }))
    })
    await waitFor(() => expect(stopCalls()).toHaveLength(1))

    const contexts = mockRunMutation.mock.calls.map(([input]) => (input as MutationInput).context)
    expect(contexts.map((context) => context.action)).toEqual(['timer-notes', 'timer-stop'])
    for (const context of contexts) {
      expect(context).not.toHaveProperty('resourceKind')
      expect(context).not.toHaveProperty('resourceId')
    }
  })
})
