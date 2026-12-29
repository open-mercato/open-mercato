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

export async function instanceApiRequest(
  request: APIRequestContext,
  method: string,
  path: string,
  options: {
    token: string
    data?: unknown
    headers?: Record<string, string>
    baseUrl?: string
  },
) {
  if (!options.baseUrl) {
    return apiRequest(request, method, path, options)
  }
  const url = `${options.baseUrl.replace(/\/$/, '')}${path}`
  const fetchOptions = {
    method,
    headers: {
      Authorization: `Bearer ${options.token}`,
      'Content-Type': 'application/json',
      ...(options.headers ?? {}),
    },
    data: options.data,
    timeout: 30_000,
  }
  try {
    return await request.fetch(url, fetchOptions)
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (!/timeout|idle-session|socket|ECONNRESET/i.test(message)) throw error
    await new Promise((resolve) => setTimeout(resolve, 250))
    return request.fetch(url, fetchOptions)
  }
}

export async function readGuidedToursConfig(
  request: APIRequestContext,
  token: string,
  baseUrl?: string,
): Promise<GuidedToursConfig | null> {
  const response = await instanceApiRequest(request, 'GET', '/api/guided_tours/config', { token, baseUrl })
  if (!response.ok()) return null
  return readJsonSafe<GuidedToursConfig>(response)
}

async function findToggleId(request: APIRequestContext, token: string, baseUrl?: string): Promise<string | null> {
  const response = await instanceApiRequest(
    request,
    'GET',
    `/api/feature_toggles/overrides?identifier=${encodeURIComponent(STANDALONE_TOGGLE_ID)}&pageSize=100`,
    { token, baseUrl },
  )
  if (!response.ok()) return null
  const body = await readJsonSafe<{ items?: OverrideItem[] }>(response)
  return body?.items?.find((item) => item.identifier === STANDALONE_TOGGLE_ID)?.toggleId ?? null
}

async function writeOverride(
  request: APIRequestContext,
  token: string,
  toggleId: string,
  value: boolean | null,
  baseUrl?: string,
): Promise<boolean> {
  const response = await instanceApiRequest(request, 'PUT', '/api/feature_toggles/overrides', {
    token,
    data: value === null ? { toggleId, isOverride: false } : { toggleId, isOverride: true, overrideValue: value },
    baseUrl,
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
export async function openStandaloneToggle(
  request: APIRequestContext,
  token: string,
  baseUrl?: string,
): Promise<StandaloneToggleHandle | null> {
  const toggleId = await findToggleId(request, token, baseUrl)
  if (!toggleId) return null
  const originallyOn = (await readGuidedToursConfig(request, token, baseUrl))?.standalone.enabled === true
  return {
    set: (value) => writeOverride(request, token, toggleId, value, baseUrl),
    restore: async () => {
      await writeOverride(request, token, toggleId, originallyOn ? true : null, baseUrl)
    },
  }
}

export async function listTours(
  request: APIRequestContext,
  token: string,
  baseUrl?: string,
): Promise<{ status: number; items: TourListItem[] }> {
  const response = await instanceApiRequest(request, 'GET', '/api/guided_tours/tours', { token, baseUrl })
  const body = response.ok() ? await readJsonSafe<{ items?: TourListItem[] }>(response) : null
  return { status: response.status(), items: body?.items ?? [] }
}
