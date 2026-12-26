import { stripBasePath } from '@open-mercato/shared/lib/url/basePath'
import { matchRoutePattern, substituteRouteParams } from '@open-mercato/shared/lib/guided-tours/route-pattern'
import type { GuidedTourListItem } from '../../data/validators'
import { resolveAnchor, scrollAnchorIntoView } from '../core/resolver'
import { trackElementRect, type TrackedRect } from '../core/tracker'
import type { TourPersistence } from './persistence'
import {
  initialTourEngineState,
  tourEngineReducer,
  type EngineTour,
  type TourEngineAction,
  type TourEngineState,
} from './reducer'

export type StandaloneView = {
  engine: TourEngineState
  rect: TrackedRect | null
}

export type TourEngineOptions = {
  win: Window
  anchorTimeoutMs: number
  persistence: TourPersistence
  navigate: (path: string) => void
  reducedMotion: () => boolean
  onError: (error: unknown) => void
}

export type TourEngine = {
  getView: () => StandaloneView
  subscribe: (listener: () => void) => () => void
  dispatch: (action: TourEngineAction) => void
  start: (tour: GuidedTourListItem, options?: { restart?: boolean }) => void
  isRunning: () => boolean
  handleRouteChange: (pathname: string) => void
  dispose: () => void
}

export function resolveStepPath(route: string, params: Record<string, string | number> | undefined): string | null {
  try {
    return substituteRouteParams(route, params ?? {})
  } catch {
    return null
  }
}

export function createTourEngine(options: TourEngineOptions): TourEngine {
  const { win, persistence } = options
  let view: StandaloneView = { engine: initialTourEngineState, rect: null }
  const listeners = new Set<() => void>()
  let stepController: AbortController | null = null
  let stepTeardown: Array<() => void> = []
  let disposed = false

  const publish = (next: StandaloneView) => {
    view = next
    for (const listener of Array.from(listeners)) listener()
  }

  const currentStep = () => {
    const { tour, stepIndex, status } = view.engine
    if (!tour || status !== 'running') return null
    return tour.steps[stepIndex] ?? null
  }

  const teardownStep = () => {
    stepController?.abort()
    stepController = null
    for (const dispose of stepTeardown.splice(0)) dispose()
  }

  const attach = (element: HTMLElement, revision: number) => {
    const step = currentStep()
    if (!step) return
    scrollAnchorIntoView(element, { reducedMotion: options.reducedMotion() })
    stepTeardown.push(
      trackElementRect(element, (rect) => {
        if (view.engine.revision !== revision) return
        publish({ ...view, rect })
      }),
    )
    if (step.advanceOn.type === 'click') {
      const stepKey = step.key
      const onClick = () => {
        win.setTimeout(() => dispatch({ type: 'advance', stepKey }), 0)
      }
      element.addEventListener('click', onClick)
      stepTeardown.push(() => element.removeEventListener('click', onClick))
    }
  }

  const resolveStep = () => {
    teardownStep()
    const step = currentStep()
    if (!step || disposed) return
    const revision = view.engine.revision
    if (view.rect) publish({ ...view, rect: null })
    const controller = new AbortController()
    stepController = controller
    resolveAnchor({
      anchor: step.anchor,
      params: step.anchorParams,
      timeoutMs: options.anchorTimeoutMs,
      signal: controller.signal,
    })
      .then((result) => {
        if (disposed || controller.signal.aborted || view.engine.revision !== revision) return
        if (result.status === 'missing') {
          dispatch({ type: 'anchorMissing', revision })
          return
        }
        dispatch({ type: 'anchorFound', revision })
        attach(result.element, revision)
      })
      .catch(options.onError)
  }

  const enterStep = () => {
    const step = currentStep()
    if (!step) {
      teardownStep()
      if (view.rect) publish({ ...view, rect: null })
      return
    }
    if (step.route && matchRoutePattern(step.route, stripBasePath(win.location.pathname)) === null) {
      const path = resolveStepPath(step.route, step.anchorParams)
      if (path) options.navigate(path)
    }
    resolveStep()
  }

  const persist = (state: TourEngineState) => {
    const intent = state.pendingSave
    if (!intent) return
    persistence
      .save(intent)
      .then((outcome) => {
        if (disposed || outcome.kind !== 'adopt') return
        if (view.engine.tour?.id !== intent.tourId) return
        dispatch({ type: 'adopt', state: outcome.state })
      })
      .catch(options.onError)
  }

  function dispatch(action: TourEngineAction) {
    if (disposed) return
    const previous = view.engine
    const next = tourEngineReducer(previous, action)
    if (next === previous) return
    publish({ ...view, engine: next })
    if (next.revision === previous.revision) return
    persist(next)
    enterStep()
  }

  const handleRouteChange = (pathname: string) => {
    const step = currentStep()
    if (!step || disposed) return
    if (step.advanceOn.type === 'route' && matchRoutePattern(step.advanceOn.route, pathname) !== null) {
      dispatch({ type: 'advance', stepKey: step.key })
      return
    }
    resolveStep()
  }

  return {
    getView: () => view,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    dispatch,
    start: (tour: GuidedTourListItem, startOptions: { restart?: boolean } = {}) => {
      const engineTour: EngineTour = { id: tour.id, version: tour.version, steps: tour.steps }
      persistence.remember(tour.state, tour.id)
      const resume = !startOptions.restart && tour.state?.status === 'in_progress' ? tour.state.stepKey : null
      const unchanged = resume !== null && tour.steps.some((step) => step.key === resume)
      dispatch({ type: 'start', tour: engineTour, stepKey: resume, persist: !unchanged })
    },
    isRunning: () => view.engine.status !== 'idle',
    handleRouteChange,
    dispose: () => {
      if (disposed) return
      teardownStep()
      disposed = true
      listeners.clear()
    },
  }
}
