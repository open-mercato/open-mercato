export const GUIDED_TOUR_START_EVENT = 'om:guided-tours:start'

export type GuidedTourStartDetail = {
  tourId: string
  restart?: boolean
}

export function readGuidedTourStartDetail(event: Event): GuidedTourStartDetail | null {
  const detail = (event as CustomEvent<unknown>).detail
  if (!detail || typeof detail !== 'object') return null
  const candidate = detail as Record<string, unknown>
  if (typeof candidate.tourId !== 'string' || !candidate.tourId) return null
  return { tourId: candidate.tourId, restart: candidate.restart === true }
}

export function startGuidedTour(tourId: string, options: { restart?: boolean } = {}): void {
  if (typeof window === 'undefined') return
  const detail: GuidedTourStartDetail = { tourId, ...(options.restart ? { restart: true } : {}) }
  window.dispatchEvent(new CustomEvent<GuidedTourStartDetail>(GUIDED_TOUR_START_EVENT, { detail }))
}
