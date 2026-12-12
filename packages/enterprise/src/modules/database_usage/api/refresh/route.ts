import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { z } from 'zod'
import {
  authorizeDatabaseUsageRequest,
  buildDatabaseUsageAuthErrorResponse,
  buildDatabaseUsageJsonResponse,
} from '../../lib/authorization'
import {
  isDatabaseUsageCooldownError,
  isDatabaseUsageRefreshDisabledError,
  isDatabaseUsageUnavailableError,
  type DatabaseUsageService,
} from '../../lib/snapshotService'
import { refreshBodySchema } from '../../lib/types'

export const metadata = {
  POST: {
    requireAuth: true,
    requireFeatures: ['database_usage.refresh'],
  },
}

async function parseEmptyJsonBody(req: Request): Promise<boolean> {
  const rawText = await req.text()
  if (rawText.trim().length === 0) return true
  try {
    const parsed = JSON.parse(rawText)
    return refreshBodySchema.safeParse(parsed).success
  } catch {
    return false
  }
}

export async function POST(req: Request) {
  const authResult = await authorizeDatabaseUsageRequest(req, ['database_usage.refresh'])
  if (!authResult.ok) {
    return buildDatabaseUsageAuthErrorResponse(authResult)
  }

  const validBody = await parseEmptyJsonBody(req)
  if (!validBody) {
    return buildDatabaseUsageJsonResponse(
      { error: 'Refresh request body must be empty.' },
      { status: 400 },
    )
  }

  try {
    const service = authResult.container.resolve<DatabaseUsageService>('databaseUsageService')
    const refreshed = await service.refresh()
    return buildDatabaseUsageJsonResponse(refreshed, { status: 200 })
  } catch (error) {
    if (isDatabaseUsageCooldownError(error)) {
      return buildDatabaseUsageJsonResponse(
        {
          code: 'cooldown',
          error: 'Refresh cooldown is active.',
          retryAfterSeconds: error.retryAfterSeconds,
        },
        {
          status: 429,
          headers: { 'Retry-After': String(error.retryAfterSeconds) },
        },
      )
    }
    if (isDatabaseUsageRefreshDisabledError(error)) {
      return buildDatabaseUsageJsonResponse(
        {
          code: 'refresh_disabled',
          error: 'Forced refresh is disabled without shared cross-replica coordination.',
          retryAfterSeconds: error.retryAfterSeconds,
        },
        {
          status: 429,
          headers: { 'Retry-After': String(error.retryAfterSeconds) },
        },
      )
    }
    if (isDatabaseUsageUnavailableError(error)) {
      return buildDatabaseUsageJsonResponse(
        { error: 'Database usage snapshot is currently unavailable.' },
        { status: 503 },
      )
    }
    return buildDatabaseUsageJsonResponse(
      { error: 'Failed to refresh database usage snapshot.' },
      { status: 503 },
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Refresh installation-wide database usage snapshot',
  description:
    'Requests a bounded, coalesced read-only PostgreSQL catalog metrics refresh subject to per-installation cooldown. API keys are accepted only when bound to a live installation superadmin, not organization-restricted, and both the key and its owner hold the route feature plus database_usage.automation.',
  methods: {
    POST: {
      summary: 'Refresh database usage snapshot',
      requestBody: {
        schema: refreshBodySchema,
      },
      responses: [
        { status: 200, description: 'Refreshed snapshot summary', schema: z.record(z.string(), z.unknown()) },
      ],
      errors: [
        { status: 400, description: 'Unexpected request body' },
        { status: 401, description: 'Authentication required' },
        { status: 403, description: 'Installation superadmin access required (API keys also need database_usage.automation)' },
        { status: 404, description: 'Enterprise module disabled' },
        { status: 429, description: 'Cooldown active (see Retry-After)' },
        { status: 503, description: 'No usable snapshot available' },
      ],
    },
  },
}
