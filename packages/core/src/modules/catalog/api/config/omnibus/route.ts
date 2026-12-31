import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { requireTenantWideWriteAccess } from '@open-mercato/shared/lib/auth/tenantWideWriteAccess'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/core/modules/directory/constants'
import {
  isSelectionRejectedByFeatureScope,
  resolveFeatureCheckContext,
  resolveFeatureScopedOrganizationIds,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { ModuleConfigService } from '@open-mercato/core/modules/configs/lib/module-config-service'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { omnibusConfigPatchSchema, type OmnibusConfigPatch } from '../../../data/validators'
import { OMNIBUS_CONFIG_MODULE_ID, OMNIBUS_CONFIG_NAME, omnibusConfigSchema, type OmnibusConfig } from '../../../lib/omnibusTypes'
import {
  buildOmnibusFieldErrors,
  evaluateOmnibusConfig,
  invalidOmnibusConfig,
  mergeOmnibusConfig,
  parseStoredOmnibusConfig,
  type OmnibusConfigEvaluation,
} from '../../../lib/omnibusConfig'
import { invalidateOmnibusTenantCache, resolveOmnibusCache } from '../../../lib/omnibusCache'
import { tryResolve } from '../../../lib/tryResolve'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

const logger = createLogger('catalog')

const OMNIBUS_CONFIG_RESOURCE_KIND = 'catalog.settings'

const OMNIBUS_CONFIG_READ_FEATURES = ['catalog.settings.view', 'catalog.settings.manage'] as const

export const metadata = {
  GET: { requireAuth: true },
  PATCH: { requireAuth: true, requireFeatures: ['catalog.settings.manage'] },
}

async function readStoredConfig(service: ModuleConfigService, tenantId: string): Promise<OmnibusConfig | null> {
  const raw = await service.getValue<unknown>(OMNIBUS_CONFIG_MODULE_ID, OMNIBUS_CONFIG_NAME, { scope: { tenantId } })
  const config = parseStoredOmnibusConfig(raw)
  if (raw !== null && raw !== undefined && !config) {
    logger.warn('[internal] catalog omnibus stored config is invalid; treating it as unset', { tenantId })
  }
  return config
}

function evaluatePatch(existing: OmnibusConfig | null, payload: unknown): OmnibusConfigEvaluation & { patch?: OmnibusConfigPatch } {
  const parsed = omnibusConfigPatchSchema.safeParse(payload)
  if (!parsed.success) return invalidOmnibusConfig(buildOmnibusFieldErrors(parsed.error.issues))
  return { ...evaluateOmnibusConfig(mergeOmnibusConfig(existing, parsed.data)), patch: parsed.data }
}

function deriveScopeOrganizationId(scope: OrganizationScope): string | null {
  if (scope.selectedId) return scope.selectedId
  if (Array.isArray(scope.filterIds) && scope.filterIds.length === 1) return scope.filterIds[0]
  if (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 1) return scope.allowedIds[0]
  return null
}

async function resolveValidatedScope(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  auth: NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>,
  req: Request,
): Promise<{ tenantId: string; organizationId: string | null; organizationScope: OrganizationScope }> {
  const isGetRequest = req.method.toUpperCase() === 'GET'
  const rbacService = tryResolve<RbacService>(container, 'rbacService')
  let organizationScope: OrganizationScope
  if (isGetRequest && typeof rbacService?.resolveEffectiveOrganization === 'function') {
    const featureContext = await resolveFeatureCheckContext({
      container,
      auth,
      request: req,
      requiredFeatures: [OMNIBUS_CONFIG_READ_FEATURES[0]],
      legacyFeatureSets: [[OMNIBUS_CONFIG_READ_FEATURES[1]]],
    })
    if (featureContext.outsideScope) {
      throw new CrudHttpError(403, { error: 'Forbidden' })
    }
    organizationScope = featureContext.scope
  } else {
    organizationScope = await resolveOrganizationScopeForRequest({
      container,
      auth,
      request: req,
    })
  }
  const hasEmptyAllowedScope = Array.isArray(organizationScope.allowedIds) && organizationScope.allowedIds.length === 0
  if (hasEmptyAllowedScope) {
    throw new CrudHttpError(403, { error: 'Forbidden' })
  }
  if (isSelectionRejectedByFeatureScope(organizationScope)) {
    throw new CrudHttpError(403, { error: 'Forbidden' })
  }
  if (organizationScope.selectionRejected) {
    const { translate } = await resolveTranslations()
    const headers = isGetRequest
      ? { 'set-cookie': `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax` }
      : undefined
    throw new CrudHttpError(
      422,
      {
        error: translate(
          'directory.errors.organizationSelectionInvalid',
          'Your selected organization is no longer available. Please re-select an organization and try again.',
        ),
        code: 'organization_selection_invalid',
      },
      headers ? { headers } : undefined,
    )
  }
  if (isExplicitlyEmptyOrganizationScope(organizationScope)) {
    throw new CrudHttpError(403, { error: 'Forbidden' })
  }
  const tenantId = organizationScope.tenantId ?? auth.tenantId
  if (!tenantId) {
    throw new CrudHttpError(401, { error: 'Unauthorized' })
  }
  return {
    tenantId,
    organizationId: deriveScopeOrganizationId(organizationScope),
    organizationScope,
  }
}

async function hasOmnibusReadAccess(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  rbacService: RbacService,
  subject: string,
  tenantId: string,
  organizationId: string | null,
  organizationScope: OrganizationScope,
): Promise<boolean> {
  if (organizationId !== null) {
    const scope = { tenantId, organizationId }
    for (const feature of OMNIBUS_CONFIG_READ_FEATURES) {
      if (await rbacService.userHasAllFeatures(subject, [feature], scope)) {
        return true
      }
    }
    return false
  }
  const em = tryResolve<EntityManager>(container, 'em')
  if (em && typeof rbacService.resolveFeatureOrganizationAccess === 'function') {
    const candidateOrgIds = organizationScope.filterIds ?? organizationScope.allowedIds ?? null
    for (const feature of OMNIBUS_CONFIG_READ_FEATURES) {
      const approvedOrgIds = await resolveFeatureScopedOrganizationIds({
        em,
        rbac: rbacService,
        subject,
        tenantId,
        organizationIds: candidateOrgIds,
        requiredFeatures: [feature],
      })
      if (approvedOrgIds === null || approvedOrgIds.length > 0) {
        return true
      }
    }
    return false
  }
  const scope = { tenantId, organizationId: null }
  for (const feature of OMNIBUS_CONFIG_READ_FEATURES) {
    if (await rbacService.userHasAllFeatures(subject, [feature], scope)) {
      return true
    }
  }
  return false
}

export async function GET(req: Request) {
  try {
    const auth = await getAuthFromRequest(req)
    if (!auth || !auth.tenantId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    const container = await createRequestContainer()
    const { tenantId, organizationId, organizationScope } = await resolveValidatedScope(container, auth, req)
    const rbacService = container.resolve('rbacService') as RbacService
    const canRead = await hasOmnibusReadAccess(
      container,
      rbacService,
      auth.sub,
      tenantId,
      organizationId,
      organizationScope,
    )
    if (!canRead) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    const service = tryResolve<ModuleConfigService>(container, 'moduleConfigService')
    if (!service) return NextResponse.json({})
    const config = await readStoredConfig(service, tenantId)
    return NextResponse.json(config ?? {})
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status, ...(err.headers ? { headers: err.headers } : {}) })
    }
    logger.error('catalog.config.omnibus.GET failed', { err })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

export async function PATCH(req: Request) {
  try {
    const auth = await getAuthFromRequest(req)
    if (!auth || !auth.tenantId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const container = await createRequestContainer()
    const { tenantId, organizationId, organizationScope } = await resolveValidatedScope(container, auth, req)
    await requireTenantWideWriteAccess({
      container,
      userId: auth.sub,
      tenantId,
      features: ['catalog.settings.manage'],
    })

    let body: unknown
    try {
      body = await req.json()
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }

    const service = tryResolve<ModuleConfigService>(container, 'moduleConfigService')
    if (!service) {
      const { translate } = await resolveTranslations()
      return NextResponse.json(
        {
          error: translate(
            'catalog.config.omnibus.errors.storageUnavailable',
            'Omnibus settings cannot be saved because the configs module is not enabled.',
          ),
        },
        { status: 503 },
      )
    }
    const existing = await readStoredConfig(service, tenantId)

    let evaluation = evaluatePatch(existing, body)
    if (!evaluation.ok) return NextResponse.json(evaluation.body, { status: evaluation.status })

    const guardResult = await runRouteMutationGuards({
      container,
      req,
      auth: { userId: auth.sub, tenantId, organizationId, organizationScope },
      input: {
        resourceKind: OMNIBUS_CONFIG_RESOURCE_KIND,
        resourceId: OMNIBUS_CONFIG_NAME,
        operation: 'update',
        mutationPayload: evaluation.patch ?? null,
      },
    })
    if (!guardResult.ok) return guardResult.response
    if (guardResult.modifiedPayload) {
      evaluation = evaluatePatch(existing, { ...evaluation.patch, ...guardResult.modifiedPayload })
      if (!evaluation.ok) return NextResponse.json(evaluation.body, { status: evaluation.status })
    }

    const nextConfig = evaluation.config
    // optimistic-lock-exempt: single tenant-scoped config blob merged server-side; no per-record version to compare
    await service.setValue(OMNIBUS_CONFIG_MODULE_ID, OMNIBUS_CONFIG_NAME, nextConfig, { tenantId })
    await invalidateOmnibusTenantCache(resolveOmnibusCache(container), tenantId)

    await guardResult.runAfterSuccess(OMNIBUS_CONFIG_NAME)

    return NextResponse.json(nextConfig)
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status, ...(err.headers ? { headers: err.headers } : {}) })
    }
    logger.error('catalog.config.omnibus.PATCH failed', { err })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

const errorSchema = z.object({ error: z.string() }).passthrough()

const invalidConfigSchema = z.object({
  error: z.literal('Invalid config'),
  details: z.object({ fieldErrors: z.record(z.string(), z.array(z.string())) }),
})

const backfillRequiredSchema = z.object({
  field: z.literal('enabled'),
  error: z.literal('backfill_required_before_enable'),
  channels: z.array(z.string()),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Catalog',
  summary: 'Omnibus price-reference configuration',
  methods: {
    GET: {
      summary: 'Read the tenant Omnibus configuration',
      description: 'Returns the tenant-scoped Omnibus configuration with defaults applied, or an empty object when it has never been configured.',
      tags: ['Catalog'],
      responses: [
        { status: 200, description: 'Tenant Omnibus configuration ({} when unset)', schema: omnibusConfigSchema.partial() },
      ],
      errors: [
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
      ],
    },
    PATCH: {
      summary: 'Update the tenant Omnibus configuration',
      description:
        'Shallow-merges the provided top-level fields into the stored tenant configuration (a provided `channels` map replaces the stored one; `null` clears `defaultPresentedPriceKindId`). Per-channel member-state derogation rules (`progressiveReductionRule`, `progressiveMaxGapDays`, `perishableGoodsRule`, `newArrivalRule`, `newArrivalsLookbackDays`) are accepted; `backfillCoverage` is rejected. Enabling requires a resolvable presented price kind and completed backfill coverage for every in-scope EU channel.',
      tags: ['Catalog'],
      requestBody: { schema: omnibusConfigPatchSchema },
      responses: [{ status: 200, description: 'Merged Omnibus configuration', schema: omnibusConfigSchema }],
      errors: [
        { status: 400, description: 'Invalid JSON body or invalid config', schema: invalidConfigSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 422, description: 'Backfill required before enabling, selected organization invalid, or blocked by a mutation guard', schema: z.union([backfillRequiredSchema, errorSchema]) },
        { status: 503, description: 'Omnibus config storage unavailable (configs module disabled)', schema: errorSchema },
      ],
    },
  },
}
