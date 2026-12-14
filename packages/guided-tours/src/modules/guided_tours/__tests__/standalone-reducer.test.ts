import {
  initialTourEngineState,
  tourEngineReducer,
  type EngineTour,
  type TourEngineAction,
  type TourEngineState,
} from '../runtime/standalone/reducer'

const tour: EngineTour = {
  id: 'workflows.first-run',
  version: 2,
  steps: [
    { key: 'open', anchor: 'workflows.definitions.row', titleKey: 't1', advanceOn: { type: 'route', route: '/backend/definitions/:id' } },
    { key: 'explain', anchor: 'workflows.definition.steps', titleKey: 't2', advanceOn: { type: 'next' } },
    { key: 'start', anchor: 'workflows.definition.start-button', titleKey: 't3', advanceOn: { type: 'event', event: 'workflows.instance.started' } },
  ],
}

function run(...actions: TourEngineAction[]): TourEngineState {
  return actions.reduce(tourEngineReducer, initialTourEngineState)
}

describe('tourEngineReducer', () => {
  it('starts at the first step and asks to persist in_progress', () => {
    const state = run({ type: 'start', tour })
    expect(state.status).toBe('running')
    expect(state.stepIndex).toBe(0)
    expect(state.anchor).toBe('resolving')
    expect(state.pendingSave).toEqual({ tourId: tour.id, tourVersion: 2, status: 'in_progress', stepKey: 'open', stepIndex: 0 })
  })

  it('resumes at a saved step key and falls back to the first step for unknown keys', () => {
    expect(run({ type: 'start', tour, stepKey: 'explain' }).stepIndex).toBe(1)
    expect(run({ type: 'start', tour, stepKey: 'gone' }).stepIndex).toBe(0)
  })

  it('starts without a pending save when asked not to persist', () => {
    const state = run({ type: 'start', tour, stepKey: 'explain', persist: false })
    expect(state.status).toBe('running')
    expect(state.stepIndex).toBe(1)
    expect(state.pendingSave).toBeNull()
  })

  it('moves forward and back with next/back, persisting each step', () => {
    const forward = run({ type: 'start', tour }, { type: 'next' })
    expect(forward.stepIndex).toBe(1)
    expect(forward.pendingSave?.stepKey).toBe('explain')
    const back = tourEngineReducer(forward, { type: 'back' })
    expect(back.stepIndex).toBe(0)
    expect(back.revision).toBe(forward.revision + 1)
    expect(tourEngineReducer(back, { type: 'back' })).toBe(back)
  })

  it('advances only when the advance targets the current step', () => {
    const started = run({ type: 'start', tour })
    expect(tourEngineReducer(started, { type: 'advance', stepKey: 'explain' })).toBe(started)
    expect(tourEngineReducer(started, { type: 'advance', stepKey: 'open' }).stepIndex).toBe(1)
  })

  it('completes after the last step through next, advance or skip', () => {
    const atLast = run({ type: 'start', tour, stepKey: 'start' })
    for (const action of [{ type: 'next' }, { type: 'skip' }, { type: 'advance', stepKey: 'start' }] as TourEngineAction[]) {
      const done = tourEngineReducer(atLast, action)
      expect(done.status).toBe('completed')
      expect(done.pendingSave).toEqual(expect.objectContaining({ status: 'completed', stepKey: 'start' }))
    }
    const closed = tourEngineReducer(tourEngineReducer(atLast, { type: 'next' }), { type: 'close' })
    expect(closed.status).toBe('idle')
    expect(closed.pendingSave).toBeNull()
  })

  it('skips a missing step to the next one', () => {
    const started = run({ type: 'start', tour })
    const missing = tourEngineReducer(started, { type: 'anchorMissing', revision: started.revision })
    expect(missing.anchor).toBe('missing')
    expect(tourEngineReducer(missing, { type: 'skip' }).stepIndex).toBe(1)
  })

  it('dismisses with the current step and ignores dismiss when idle', () => {
    const started = run({ type: 'start', tour }, { type: 'next' })
    const dismissed = tourEngineReducer(started, { type: 'dismiss' })
    expect(dismissed.status).toBe('idle')
    expect(dismissed.pendingSave).toEqual(expect.objectContaining({ status: 'dismissed', stepKey: 'explain' }))
    expect(tourEngineReducer(initialTourEngineState, { type: 'dismiss' })).toBe(initialTourEngineState)
  })

  it('ignores anchor results from a stale revision', () => {
    const started = run({ type: 'start', tour })
    const moved = tourEngineReducer(started, { type: 'next' })
    expect(tourEngineReducer(moved, { type: 'anchorFound', revision: started.revision })).toBe(moved)
    expect(tourEngineReducer(moved, { type: 'anchorFound', revision: moved.revision }).anchor).toBe('found')
  })

  it('adopts the server state without asking to persist', () => {
    const started = run({ type: 'start', tour })
    const base = { tourId: tour.id, tourVersion: 2, startedAt: null, completedAt: null, dismissedAt: null, updatedAt: 'x' }
    const moved = tourEngineReducer(started, { type: 'adopt', state: { ...base, status: 'in_progress', stepKey: 'start' } })
    expect(moved.stepIndex).toBe(2)
    expect(moved.pendingSave).toBeNull()
    expect(moved.revision).toBe(started.revision + 1)
    const ended = tourEngineReducer(started, { type: 'adopt', state: { ...base, status: 'completed', stepKey: 'start' } })
    expect(ended.status).toBe('idle')
    expect(ended.pendingSave).toBeNull()
  })
})
