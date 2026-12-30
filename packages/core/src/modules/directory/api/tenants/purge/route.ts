import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import { enforceIpRateLimit, getClientIp, RATE_LIMIT_FALLBACK_KEY, rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveIsSuperAdmin } from '@open-mercato/core/modules/auth/lib/tenantAccess'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { tenantPurgeSchema } from '@open-mercato/core/modules/directory/data/validators'
import { directoryErrorSchema, directoryTag } from '@open-mercato/core/modules/directory/api/openapi'
import {
  TenantHardPurgeError,
  isTenantPurgeApiEnabled,
  runTenantHardPurge,
} from '@open-mercato/core/modules/directory/lib/tenantHardPurge'

const logger = createLogger('directory').child({ component: 'tenant-purge-route' })

const TENANT_PURGE_FEATURE = 'directory.tenants.purge'

type ActionLogServiceLike = {
  log?: (input: Record<string, unknown>) => Promise<unknown>
}

const purgeRateLimitConfig = readEndpointRateLimitConfig('TENANT_PURGE', {
  points: 10, duration: 60, blockDuration: 60, keyPrefix: 'tenant-purge',
})

export const metadata = {
  POST: { requireAuth: true, requireFeatures: [TENANT_PURGE_FEATURE], honorsBodyTenantId: true },
}

const purgeResponseSchema = z.object({
  tenantId: z.string(),
  dryRun: z.boolean(),
  totalRows: z.number(),
  tables: z.array(z.object({ table: z.string(), strategy: z.string(), rows: z.number() })),
  externalCleanup: z.object({ cacheCleared: z.boolean(), searchPurgedEntities: z.number() }),
})

const noStoreHeaders = { 'Cache-Control': 'no-store' }

async function apiKeyHasExplicitPurgeGrant(auth: NonNullable<AuthContext>, rbac: RbacService | undefined): Promise<boolean> {
  if (!auth.sub || !rbac || typeof rbac.loadAcl !== 'function') return false
  const grantTenantId = (typeof auth.actorTenantId === 'string' ? auth.actorTenantId : auth.tenantId) ?? null
  const acl = await rbac.loadAcl(auth.sub, { tenantId: grantTenantId, organizationId: null, tenantWide: true })
  const explicitGrants = (acl?.features ?? []).filter((grant) => grant !== '*' && !grant.endsWith('.*'))
  return authorizeFeatures([TENANT_PURGE_FEATURE], { grantedFeatures: explicitGrants })
}

export async function POST(req: Request, ctx?: { auth?: AuthContext }) {
  const { translate } = await resolveTranslations()
  const jsonError = (key: string, fallback: string, status: number) =>
    NextResponse.json({ error: translate(key, fallback) }, { status, headers: noStoreHeaders })

  if (!isTenantPurgeApiEnabled()) return jsonError('directory.tenantPurge.errors.disabled', 'Not found', 404)
  const auth = ctx?.auth ?? await getAuthFromRequest(req)
  if (!auth) return jsonError('directory.tenantPurge.errors.unauthorized', 'Unauthorized', 401)

  const rateLimitResponse = await enforceIpRateLimit(req, purgeRateLimitConfig, {
    key: (clientIp) => clientIp ?? (auth.sub ? `actor:${auth.sub}` : RATE_LIMIT_FALLBACK_KEY),
    errorMessage: translate('api.errors.rateLimit', 'Too many requests. Please try again later.'),
    failClosed: true,
    unavailableMessage: translate('api.errors.serviceUnavailable', 'Service temporarily unavailable. Please try again in a moment.'),
    telemetryModule: 'directory',
    telemetryCode: 'directory.tenant_purge_rate_limit_failed',
  })
  if (rateLimitResponse) {
    rateLimitResponse.headers.set('Cache-Control', 'no-store')
    return rateLimitResponse
  }

  const parsed = tenantPurgeSchema.safeParse(await readJsonSafe(req, {}))
  if (!parsed.success) return jsonError('directory.tenantPurge.errors.invalidRequest', 'Invalid tenant purge request', 422)
  const { tenantId, confirm } = parsed.data
  const dryRun = parsed.data.dryRun !== false

  const container = await createRequestContainer()
  if (!(await resolveIsSuperAdmin({ auth, container }))) {
    return jsonError('directory.tenantPurge.errors.superAdminRequired', 'Only super administrators can purge tenants', 403)
  }
  if (auth.isApiKey) {
    const rbac = tryResolve<RbacService>(container, 'rbacService')
    if (!(await apiKeyHasExplicitPurgeGrant(auth, rbac))) {
      return jsonError('directory.tenantPurge.errors.superAdminRequired', 'Only super administrators can purge tenants', 403)
    }
  }
  const actorHomeTenantId = typeof auth.actorTenantId === 'string' ? auth.actorTenantId : null
  const normalizedTargetTenantId = tenantId.toLowerCase()
  if (
    (auth.tenantId && auth.tenantId.toLowerCase() === normalizedTargetTenantId)
    || (actorHomeTenantId && actorHomeTenantId.toLowerCase() === normalizedTargetTenantId)
  ) {
    return jsonError('directory.tenantPurge.errors.ownTenant', 'You cannot purge the tenant you are signed in to', 409)
  }
  if (!dryRun && confirm?.toLowerCase() !== normalizedTargetTenantId) {
    return jsonError('directory.tenantPurge.errors.confirmationRequired', 'Confirm the purge by repeating the tenant id', 422)
  }

  let runAfterGuardSuccess: ((resourceId?: string) => Promise<void>) | null = null
  if (!dryRun) {
    const guardResult = await runRouteMutationGuards({
      container,
      req,
      auth: { tenantId: (actorHomeTenantId ?? auth.tenantId) ?? '', organizationId: null, userId: auth.sub ?? '' },
      input: { resourceKind: 'directory.tenant', resourceId: tenantId, operation: 'delete' },
      legacyOperation: 'delete',
    })
    if (!guardResult.ok) {
      guardResult.response.headers.set('Cache-Control', 'no-store')
      return guardResult.response
    }
    runAfterGuardSuccess = guardResult.runAfterSuccess
  }

  try {
    const result = await runTenantHardPurge(container.resolve('em') as EntityManager, container, {
      tenantId,
      dryRun,
      confirm,
      actorId: auth.sub ?? null,
    })
    if (runAfterGuardSuccess) await runAfterGuardSuccess(tenantId)
    if (!dryRun) {
      try {
        const actionLogService = tryResolve<ActionLogServiceLike>(container, 'actionLogService')
        if (actionLogService && typeof actionLogService.log === 'function') {
          await actionLogService.log({
            tenantId: (actorHomeTenantId ?? auth.tenantId) ?? null,
            organizationId: null,
            actorUserId: auth.sub ?? null,
            commandId: 'directory.tenants.purge',
            actionLabel: 'Hard-purge tenant',
            resourceKind: 'directory.tenant',
            resourceId: tenantId,
            context: {
              targetTenantId: tenantId,
              actorId: auth.sub ?? null,
              clientIp: getClientIp(req),
              totalRows: result.totalRows,
              tables: result.tables.length,
              isApiKey: auth.isApiKey === true,
            },
          })
        }
      } catch (auditError) {
        logger.warn('Failed to write tenant purge action log', { err: auditError, tenantId, actorId: auth.sub ?? null })
        reportTelemetryError(auditError, { module: 'directory', code: 'directory.tenant_purge_action_log_failed' })
      }
    }
    return NextResponse.json(result, { headers: noStoreHeaders })
  } catch (error) {
    if (isCrudHttpError(error)) {
      return NextResponse.json(error.body, { status: error.status, headers: noStoreHeaders })
    }
    if (error instanceof TenantHardPurgeError) {
      if (error.code === 'tenant_not_found') return jsonError('directory.tenantPurge.errors.notFound', 'Tenant not found', 404)
      if (error.code === 'last_tenant') return jsonError('directory.tenantPurge.errors.lastTenant', 'The only remaining tenant cannot be purged', 409)
      if (error.code === 'foreign_key_blocked') return jsonError('directory.tenantPurge.errors.blocked', 'The tenant is still referenced by other data and was not purged', 409)
      return jsonError('directory.tenantPurge.errors.invalidRequest', 'Invalid tenant purge request', 422)
    }
    throw error
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: directoryTag,
  summary: 'Hard-purge a tenant',
  methods: {
    POST: {
      summary: 'Permanently delete a tenant and all of its data',
      description:
        'Disabled unless `OM_TENANT_PURGE_API_ENABLED=true`. Super administrators only; requires the `directory.tenants.purge` feature (API keys must carry the grant explicitly, not via wildcards). Defaults to a dry run that reports per-table row counts (`ON DELETE CASCADE` child tables without `tenant_id` are deleted by PostgreSQL cascade during a real purge and omitted from `dryRun` counts). A real purge requires `dryRun: false` and `confirm` equal to `tenantId`, runs in a single transaction under the tenant lifecycle lock, and cannot be undone. Use `directory.tenants.delete` for the reversible soft delete.',
      requestBody: { contentType: 'application/json', schema: tenantPurgeSchema },
      responses: [{ status: 200, description: 'Dry-run report or purge result', schema: purgeResponseSchema }],
      errors: [
        { status: 401, description: 'Unauthenticated', schema: directoryErrorSchema },
        { status: 403, description: 'Caller is not a super administrator or lacks explicit API-key grant', schema: directoryErrorSchema },
        { status: 404, description: 'Feature disabled or tenant not found', schema: directoryErrorSchema },
        { status: 409, description: 'Own tenant, last tenant, active privacy purge interlock, or blocked by foreign keys', schema: directoryErrorSchema },
        { status: 422, description: 'Validation or confirmation failed', schema: directoryErrorSchema },
        { status: 429, description: 'Rate limited', schema: rateLimitErrorSchema },
        { status: 503, description: 'Rate limiter unavailable (fail-closed)', schema: directoryErrorSchema },
      ],
    },
  },
}
