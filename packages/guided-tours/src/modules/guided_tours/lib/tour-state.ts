import type { GuidedTourState } from '../data/entities'
import type { TourStateResponse } from '../data/validators'

export const SAVE_TOUR_STATE_COMMAND_ID = 'guided_tours.tour_state.save'
export const TOUR_STATE_RESOURCE_KIND = 'guided_tours.tour_state'

function iso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null
}

export function toTourStateResponse(row: GuidedTourState): TourStateResponse {
  return {
    tourId: row.tourId,
    tourVersion: row.tourVersion,
    status: row.status,
    stepKey: row.stepKey ?? null,
    startedAt: iso(row.startedAt),
    completedAt: iso(row.completedAt),
    dismissedAt: iso(row.dismissedAt),
    updatedAt: row.updatedAt.toISOString(),
  }
}
