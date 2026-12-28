import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { resolveIsSuperAdmin } from '@open-mercato/core/modules/auth/lib/tenantAccess'
import {
  TenantHardPurgeError,
  isTenantPurgeApiEnabled,
  runTenantHardPurge,
} from '@open-mercato/core/modules/directory/lib/tenantHardPurge'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['directory.tenants.purge'] },
}

const purgeRequestSchema = z.object({
  tenantId: z.string().uuid(),
  dryRun: z.boolean().optional(),
  confirm: z.string().uuid().optional(),
}).strict()

const purgeResponseSchema = z.object({
  tenantId: z.string(),
  dryRun: z.boolean(),
  totalRows: z.number(),
  tables: z.array(z.object({ table: z.string(), strategy: z.string(), rows: z.number() })),
  externalCleanup: z.object({ cacheCleared: z.boolean(), searchPurgedEntities: z.number() }),
})

const errorSchema = z.object({ error: z.string() })
const noStoreHeaders = { 'Cache-Control': 'no-store' }

export async function POST(req: Request) {
  const { translate } = await resolveTranslations()
  const jsonError = (key: string, fallback: string, status: number) =>
    NextResponse.json({ error: translate(key, fallback) }, { status, headers: noStoreHeaders })

  if (!isTenantPurgeApiEnabled()) return jsonError('directory.tenantPurge.errors.disabled', 'Not found', 404)
  const auth = await getAuthFromRequest(req)
  if (!auth) return jsonError('directory.tenantPurge.errors.unauthorized', 'Unauthorized', 401)

  const parsed = purgeRequestSchema.safeParse(await readJsonSafe(req, {}))
  if (!parsed.success) return jsonError('directory.tenantPurge.errors.invalidRequest', 'Invalid tenant purge request', 422)
  const { tenantId, confirm } = parsed.data
  const dryRun = parsed.data.dryRun !== false

  const container = await createRequestContainer()
  if (!(await resolveIsSuperAdmin({ auth, container }))) {
    return jsonError('directory.tenantPurge.errors.superAdminRequired', 'Only super administrators can purge tenants', 403)
  }
  if (auth.tenantId && auth.tenantId.toLowerCase() === tenantId.toLowerCase()) {
    return jsonError('directory.tenantPurge.errors.ownTenant', 'You cannot purge the tenant you are signed in to', 409)
  }
  if (!dryRun && confirm?.toLowerCase() !== tenantId.toLowerCase()) {
    return jsonError('directory.tenantPurge.errors.confirmationRequired', 'Confirm the purge by repeating the tenant id', 422)
  }

  let runAfterGuardSuccess: ((resourceId?: string) => Promise<void>) | null = null
  if (!dryRun) {
    const guardResult = await runRouteMutationGuards({
      container,
      req,
      auth: { tenantId: auth.tenantId ?? '', organizationId: null, userId: auth.sub ?? '' },
      input: { resourceKind: 'directory.tenant', resourceId: tenantId, operation: 'delete' },
      legacyOperation: 'delete',
    })
    if (!guardResult.ok) return guardResult.response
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
    return NextResponse.json(result, { headers: noStoreHeaders })
  } catch (error) {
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
  tag: 'Directory',
  summary: 'Hard-purge a tenant',
  methods: {
    POST: {
      summary: 'Permanently delete a tenant and all of its data',
      description:
        'Disabled unless `OM_TENANT_PURGE_API_ENABLED=true`. Super administrators only; requires the `directory.tenants.purge` feature. Defaults to a dry run that reports per-table row counts. A real purge requires `dryRun: false` and `confirm` equal to `tenantId`, runs in a single transaction under the tenant lifecycle lock, and cannot be undone. Use `directory.tenants.delete` for the reversible soft delete.',
      requestBody: { contentType: 'application/json', schema: purgeRequestSchema },
      responses: [{ status: 200, description: 'Dry-run report or purge result', schema: purgeResponseSchema }],
      errors: [
        { status: 403, description: 'Caller is not a super administrator', schema: errorSchema },
        { status: 404, description: 'Feature disabled or tenant not found', schema: errorSchema },
        { status: 409, description: 'Own tenant, last tenant, or blocked by foreign keys', schema: errorSchema },
        { status: 422, description: 'Validation or confirmation failed', schema: errorSchema },
      ],
    },
  },
}
