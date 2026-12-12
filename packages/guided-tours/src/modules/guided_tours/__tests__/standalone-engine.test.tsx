/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import type { GuidedTourListItem } from '../data/validators'
import { createTourEngine, type TourEngine } from '../runtime/standalone/engine'
import { StandaloneTourHost } from '../runtime/standalone/engine-host'
import { fallbackTranslate } from '../runtime/standalone/mount'
import type { PersistOutcome, TourPersistence } from '../runtime/standalone/persistence'

const tour: GuidedTourListItem = {
  id: 'workflows.first-run',
  version: 1,
  titleKey: 'workflows.tours.firstRun.title',
  autoStart: false,
  stepCount: 3,
  state: null,
  steps: [
    {
      key: 'open',
      anchor: 'workflows.definitions.row',
      route: '/backend/definitions',
      titleKey: 'step.open',
      advanceOn: { type: 'route', route: '/backend/definitions/:id' },
    },
    { key: 'explain', anchor: 'workflows.definition.steps', titleKey: 'step.explain', advanceOn: { type: 'next' } },
    {
      key: 'start',
      anchor: 'workflows.definition.start-button',
      titleKey: 'step.start',
      advanceOn: { type: 'event', event: 'workflows.instance.started' },
    },
  ],
}

describe('standalone tour engine', () => {
  let save: jest.Mock<Promise<PersistOutcome>, Parameters<TourPersistence['save']>>
  let navigate: jest.Mock
  let engine: TourEngine

  beforeEach(() => {
    jest.useFakeTimers()
    window.history.replaceState(null, '', '/backend')
    save = jest.fn(async () => ({ kind: 'failed' }) as PersistOutcome)
    navigate = jest.fn()
    engine = createTourEngine({
      win: window,
      anchorTimeoutMs: 500,
      persistence: { save, remember: jest.fn() },
      navigate,
      reducedMotion: () => true,
      onError: jest.fn(),
    })
  })

  afterEach(() => {
    engine.dispose()
    jest.useRealTimers()
  })

  it('navigates to the step route, persists progress and advances on a matching route change', () => {
    engine.start(tour)
    expect(navigate).toHaveBeenCalledWith('/backend/definitions')
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'in_progress', stepKey: 'open' }))
    engine.handleRouteChange('/backend/other')
    expect(engine.getView().engine.stepIndex).toBe(0)
    engine.handleRouteChange('/backend/definitions/wd-3')
    expect(engine.getView().engine.stepIndex).toBe(1)
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'in_progress', stepKey: 'explain' }))
  })

  it('resumes an unchanged in-progress step without saving it again', () => {
    engine.start({ ...tour, state: { ...emptyState(), stepKey: 'explain' } })
    expect(engine.getView().engine.stepIndex).toBe(1)
    expect(save).not.toHaveBeenCalled()
    engine.dispatch({ type: 'next' })
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'in_progress', stepKey: 'start' }))
  })

  it('persists a resume whose saved step no longer exists', () => {
    engine.start({ ...tour, state: { ...emptyState(), stepKey: 'gone' } })
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'in_progress', stepKey: 'open' }))
  })

  it('shows the recovery state after the anchor timeout and lets the user skip or end the tour', async () => {
    render(<StandaloneTourHost engine={engine} translate={fallbackTranslate} container={document.body} />)
    act(() => engine.start({ ...tour, state: { ...emptyState(), stepKey: 'explain' } }))
    await act(async () => {
      jest.advanceTimersByTime(600)
      await Promise.resolve()
    })
    expect(engine.getView().engine.anchor).toBe('missing')
    expect(screen.getByText("We can't find this element")).toBeTruthy()
    expect(screen.getByText('Step 2 of 3')).toBeTruthy()
    fireEvent.click(screen.getByText('Skip step'))
    expect(engine.getView().engine.stepIndex).toBe(2)
    await act(async () => {
      jest.advanceTimersByTime(600)
      await Promise.resolve()
    })
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(engine.getView().engine.status).toBe('idle')
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'dismissed', stepKey: 'start' }))
  })

  it('advances a next step with Cmd/Ctrl+Enter and shows the completion state', () => {
    render(<StandaloneTourHost engine={engine} translate={fallbackTranslate} container={document.body} />)
    act(() => engine.start({ ...tour, state: { ...emptyState(), stepKey: 'explain' } }))
    act(() => engine.dispatch({ type: 'anchorFound', revision: engine.getView().engine.revision }))
    act(() => {
      fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true })
    })
    expect(engine.getView().engine.stepIndex).toBe(2)
    act(() => {
      window.dispatchEvent(
        new CustomEvent('om:event', { detail: { id: 'workflows.instance.started', payload: {}, timestamp: 1 } }),
      )
    })
    expect(engine.getView().engine.status).toBe('completed')
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'completed', stepKey: 'start' }))
    expect(screen.getByText('Tour completed')).toBeTruthy()
    fireEvent.click(screen.getByText('Done'))
    expect(engine.getView().engine.status).toBe('idle')
  })

  it('adopts a more advanced server state after a conflict', async () => {
    save.mockResolvedValueOnce({ kind: 'adopt', state: { ...emptyState(), stepKey: 'start' } })
    engine.start(tour)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(engine.getView().engine.stepIndex).toBe(2)
    expect(save).toHaveBeenCalledTimes(1)
  })
})

function emptyState() {
  return {
    tourId: 'workflows.first-run',
    tourVersion: 1,
    status: 'in_progress' as const,
    stepKey: null,
    startedAt: null,
    completedAt: null,
    dismissedAt: null,
    updatedAt: '2026-12-10T10:00:00.000Z',
  }
}
