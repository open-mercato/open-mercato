import type { APIRequestContext } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const STANDALONE_TOGGLE_ID = 'guided_tours.standalone'
export const TOUR_ID = 'workflows.first-run'
export const OPTIMISTIC_LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'

export type GuidedToursConfig = {
  enabled: boolean
  standalone: { enabled: boolean }
}

export type TourState = {
  tourId: string
  tourVersion: number
  status: 'in_progress' | 'completed' | 'dismissed'
  stepKey: string | null
  updatedAt: string
}

export type TourListItem = {
  id: string
  version: number
  stepCount: number
  steps: Array<{ key: string }>
  state: TourState | null
}

type OverrideItem = { toggleId: string; identifier: string; isOverride: boolean }

export async function readGuidedToursConfig(request: APIRequestContext, token: string): Promise<GuidedToursConfig | null> {
  const response = await apiRequest(request, 'GET', '/api/guided_tours/config', { token })
  if (!response.ok()) return null
  return readJsonSafe<GuidedToursConfig>(response)
}

async function findToggleId(request: APIRequestContext, token: string): Promise<string | null> {
  const response = await apiRequest(
    request,
    'GET',
    `/api/feature_toggles/overrides?identifier=${encodeURIComponent(STANDALONE_TOGGLE_ID)}&pageSize=100`,
    { token },
  )
  if (!response.ok()) return null
  const body = await readJsonSafe<{ items?: OverrideItem[] }>(response)
  return body?.items?.find((item) => item.identifier === STANDALONE_TOGGLE_ID)?.toggleId ?? null
}

async function writeOverride(request: APIRequestContext, token: string, toggleId: string, value: boolean | null): Promise<boolean> {
  const response = await apiRequest(request, 'PUT', '/api/feature_toggles/overrides', {
    token,
    data: value === null ? { toggleId, isOverride: false } : { toggleId, isOverride: true, overrideValue: value },
  })
  return response.ok()
}

export type StandaloneToggleHandle = {
  set: (value: boolean) => Promise<boolean>
  restore: () => Promise<void>
}

/**
 * Resolves the global `guided_tours.standalone` toggle for the caller's tenant.
 * Returns null when the toggle is not seeded (the tenant was initialised before the module existed).
 * `restore()` returns the tenant to its original effective state: it re-creates the override when
 * the toggle was effectively on, and removes the override when it was off.
 */
export async function openStandaloneToggle(request: APIRequestContext, token: string): Promise<StandaloneToggleHandle | null> {
  const toggleId = await findToggleId(request, token)
  if (!toggleId) return null
  const originallyOn = (await readGuidedToursConfig(request, token))?.standalone.enabled === true
  return {
    set: (value) => writeOverride(request, token, toggleId, value),
    restore: async () => {
      await writeOverride(request, token, toggleId, originallyOn ? true : null)
    },
  }
}

export async function listTours(request: APIRequestContext, token: string): Promise<{ status: number; items: TourListItem[] }> {
  const response = await apiRequest(request, 'GET', '/api/guided_tours/tours', { token })
  const body = response.ok() ? await readJsonSafe<{ items?: TourListItem[] }>(response) : null
  return { status: response.status(), items: body?.items ?? [] }
}
