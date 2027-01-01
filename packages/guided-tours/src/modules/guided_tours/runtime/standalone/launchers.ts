import { stripBasePath } from '@open-mercato/shared/lib/url/basePath'
import { matchRoutePattern } from '@open-mercato/shared/lib/guided-tours/route-pattern'
import type { GuidedTourListItem } from '../../data/validators'
import { GUIDED_TOUR_START_EVENT, readGuidedTourStartDetail } from './start-event'

export { GUIDED_TOUR_START_EVENT, startGuidedTour, type GuidedTourStartDetail } from './start-event'

export const TOUR_QUERY_PARAM = 'tour'

export type LauncherOptions = {
  win: Window
  loadTours: () => Promise<GuidedTourListItem[]>
  start: (tour: GuidedTourListItem, options?: { restart?: boolean }) => void
  isRunning: () => boolean
  replace: (url: string) => void
  onError: (error: unknown) => void
}

let autoStartConsumed = false

/** @__internal Test-only hook — allow auto-start to fire again in the same page load. */
export function resetGuidedTourAutoStartForTests(): void {
  autoStartConsumed = false
}

export function readTourQueryParam(win: Window): string | null {
  const value = new URLSearchParams(win.location.search).get(TOUR_QUERY_PARAM)
  return value && value.trim() ? value.trim() : null
}

export function urlWithoutTourParam(win: Window): string {
  const params = new URLSearchParams(win.location.search)
  params.delete(TOUR_QUERY_PARAM)
  const query = params.toString()
  return `${stripBasePath(win.location.pathname)}${query ? `?${query}` : ''}${win.location.hash}`
}

export function pickAutoStartTour(tours: GuidedTourListItem[]): GuidedTourListItem | null {
  return tours.find((tour) => tour.autoStart && tour.state === null) ?? null
}

export function pickResumableTour(tours: GuidedTourListItem[]): GuidedTourListItem | null {
  const inProgress = tours.filter((tour) => tour.state?.status === 'in_progress')
  if (inProgress.length === 0) return null
  return inProgress.reduce((latest, tour) =>
    (tour.state?.updatedAt ?? '') > (latest.state?.updatedAt ?? '') ? tour : latest,
  )
}

export function canResumeOnPath(tour: GuidedTourListItem, pathname: string): boolean {
  const stepKey = tour.state?.stepKey
  const step = tour.steps.find((item) => item.key === stepKey) ?? tour.steps[0]
  if (!step?.route) return true
  return matchRoutePattern(step.route, pathname) !== null
}

export function installStandaloneLaunchers(options: LauncherOptions): () => void {
  const { win } = options
  let active = true

  const startById = async (tourId: string, restart: boolean) => {
    const tours = await options.loadTours()
    if (!active) return
    const tour = tours.find((item) => item.id === tourId)
    if (tour) options.start(tour, { restart })
  }

  const launchFromQuery = (tourId: string) => {
    autoStartConsumed = true
    options.replace(urlWithoutTourParam(win))
    return startById(tourId, false)
  }

  const autoStart = async () => {
    if (autoStartConsumed) return
    autoStartConsumed = true
    const tours = await options.loadTours()
    if (!active || options.isRunning()) return
    const resumable = pickResumableTour(tours)
    if (resumable) {
      if (canResumeOnPath(resumable, stripBasePath(win.location.pathname))) options.start(resumable)
      return
    }
    const tour = pickAutoStartTour(tours)
    if (tour) options.start(tour)
  }

  const onStartEvent = (event: Event) => {
    const detail = readGuidedTourStartDetail(event)
    if (!detail) return
    startById(detail.tourId, detail.restart === true).catch(options.onError)
  }

  win.addEventListener(GUIDED_TOUR_START_EVENT, onStartEvent)

  const queryTourId = readTourQueryParam(win)
  const initial = queryTourId ? launchFromQuery(queryTourId) : autoStart()
  initial.catch(options.onError)

  return () => {
    active = false
    win.removeEventListener(GUIDED_TOUR_START_EVENT, onStartEvent)
  }
}
