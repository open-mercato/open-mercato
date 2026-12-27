import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import {
  guidedTourListResponseSchema,
  saveTourStateResponseSchema,
  type GuidedTourListItem,
  type SaveTourStateInput,
  type TourStateResponse,
} from '../../data/validators'

export const GUIDED_TOURS_LIST_PATH = '/api/guided_tours/tours'

export function tourStatePath(tourId: string): string {
  return `/api/guided_tours/states/${encodeURIComponent(tourId)}`
}

export type SaveTourStateResult =
  | { kind: 'saved'; state: TourStateResponse }
  | { kind: 'conflict' }
  | { kind: 'failed'; status: number }

export async function fetchGuidedTours(): Promise<GuidedTourListItem[]> {
  const call = await apiCall<unknown>(GUIDED_TOURS_LIST_PATH, { cache: 'no-store' })
  if (!call.ok) throw new Error(`[internal] Guided tours list request failed (${call.status})`)
  const parsed = guidedTourListResponseSchema.safeParse(call.result)
  if (!parsed.success) throw new Error('[internal] Invalid guided tours list response')
  return parsed.data.items
}

export async function putTourState(
  tourId: string,
  body: SaveTourStateInput,
  updatedAt: string | null,
): Promise<SaveTourStateResult> {
  const call = await withScopedApiRequestHeaders(buildOptimisticLockHeader(updatedAt), () =>
    apiCall<unknown>(tourStatePath(tourId), {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
  if (call.status === 409) return { kind: 'conflict' }
  if (!call.ok) return { kind: 'failed', status: call.status }
  const parsed = saveTourStateResponseSchema.safeParse(call.result)
  if (!parsed.success) return { kind: 'failed', status: call.status }
  return { kind: 'saved', state: parsed.data.state }
}
