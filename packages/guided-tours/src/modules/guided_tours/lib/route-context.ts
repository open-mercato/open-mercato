import type { AwilixContainer } from 'awilix'
import { NextResponse } from 'next/server'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { organizationScopeRequiredResponse } from '@open-mercato/shared/lib/auth/organizationScope'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { loadGuidedTourRegistries } from '@open-mercato/shared/lib/guided-tours/registry-loader'
import type { ResolvedGuidedTourDefinition } from '@open-mercato/shared/lib/guided-tours/tour-definition'
import { getGuidedTourConfig } from './config'
import { isStandaloneToggleOn } from './standalone-access'

export const NO_STORE_HEADERS = { 'Cache-Control': 'private, no-store' }

export type StandaloneRouteContext = {
  container: AwilixContainer
  auth: NonNullable<AuthContext>
  userId: string
  tenantId: string
  organizationId: string
  commandCtx: CommandRuntimeContext
}

export type StandaloneRouteResolution =
  | { ok: true; context: StandaloneRouteContext }
  | { ok: false; response: Response }

function deny(error: string, status: number): StandaloneRouteResolution {
  return { ok: false, response: NextResponse.json({ error }, { status, headers: NO_STORE_HEADERS }) }
}

export async function resolveStandaloneRouteContext(req: Request): Promise<StandaloneRouteResolution> {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId) return deny('Unauthorized', 401)
  if (!getGuidedTourConfig().enabled) return deny('Not found', 404)
  const container = (await createRequestContainer()) as AwilixContainer
  if (!(await isStandaloneToggleOn(container, auth.tenantId))) return deny('Not found', 404)
  if (auth.isApiKey === true || typeof auth.sub !== 'string' || auth.sub.length === 0) return deny('Forbidden', 403)
  let organizationId: string | null
  try {
    organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  } catch (error) {
    if (isCrudHttpError(error)) {
      const headers = new Headers(error.headers)
      for (const [key, value] of Object.entries(NO_STORE_HEADERS)) {
        headers.set(key, value)
      }
      return { ok: false, response: NextResponse.json(error.body, { status: error.status, headers }) }
    }
    throw error
  }
  if (!organizationId) return { ok: false, response: organizationScopeRequiredResponse() }
  const commandCtx: CommandRuntimeContext = {
    container,
    auth,
    organizationScope: null,
    selectedOrganizationId: organizationId,
    organizationIds: [organizationId],
    request: req,
  }
  return {
    ok: true,
    context: { container, auth, userId: auth.sub, tenantId: auth.tenantId, organizationId, commandCtx },
  }
}

export async function listGuidedTourDefinitions(): Promise<ResolvedGuidedTourDefinition[]> {
  const { guidedTourEntries } = await loadGuidedTourRegistries()
  const seen = new Set<string>()
  const tours: ResolvedGuidedTourDefinition[] = []
  for (const entry of guidedTourEntries) {
    for (const tour of entry.tours) {
      if (seen.has(tour.id)) continue
      seen.add(tour.id)
      tours.push(tour)
    }
  }
  return tours
}

export async function findGuidedTourDefinition(tourId: string): Promise<ResolvedGuidedTourDefinition | null> {
  const tours = await listGuidedTourDefinitions()
  return tours.find((tour) => tour.id === tourId) ?? null
}
