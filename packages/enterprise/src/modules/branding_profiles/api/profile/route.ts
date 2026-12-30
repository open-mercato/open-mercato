import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/core/modules/directory/constants'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { serializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { requireTenantWideWriteAccess } from '@open-mercato/shared/lib/auth/tenantWideWriteAccess'
import {
  enforceCommandOptimisticLockWithGuards,
  enforceRecordGoneIsConflict,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { readBoundedRequestBytes, WebhookBodyTooLargeError } from '@open-mercato/shared/lib/webhooks/body'
import { BrandingLogoAsset, BrandingProfile } from '../../data/entities'
import { profileUpsertSchema, type ProfileUpsertInput } from '../../data/validators'
import {
  serializeBrandingProfileResponse,
  type ResetBrandingProfileInput,
  type ResetBrandingProfileResult,
  type SaveBrandingProfileInput,
  type SaveBrandingProfileResult,
} from '../../commands/profile'
import '../../commands/profile'

const logger = createLogger('branding_profiles').child({ component: 'api:profile' })

const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`

export const MAX_PROFILE_REQUEST_BYTES = 1024 * 1024 // 1 MB

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['branding_profiles.view'] },
  PUT: { requireAuth: true, requireFeatures: ['branding_profiles.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['branding_profiles.manage'] },
}

const logoSummarySchema = z.object({
  url: z.string(),
  bytes: z.number().int(),
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
})

const profileResponseItemSchema = z.object({
  id: z.string().uuid(),
  productName: z.string().nullable(),
  primaryColor: z.string().nullable(),
  accentColor: z.string().nullable(),
  logoLight: logoSummarySchema.nullable(),
  logoDark: logoSummarySchema.nullable(),
  applyToLogin: z.boolean(),
  applyToPortal: z.boolean(),
  style: z.record(z.string(), z.unknown()).nullable(),
  updatedAt: z.string(),
})

const profileGetResponseSchema = z.object({
  profile: profileResponseItemSchema.nullable(),
  defaults: z.object({
    productName: z.string(),
  }),
})

const profilePutResponseSchema = z.object({
  profile: profileResponseItemSchema,
})

const profileDeleteResponseSchema = z.object({
  ok: z.literal(true),
})

const errorSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
  fieldErrors: z.record(z.string(), z.string()).optional(),
  contrast: z
    .array(
      z.object({
        pair: z.string(),
        mode: z.enum(['light', 'dark']),
        ratio: z.number(),
        required: z.number(),
        status: z.enum(['pass', 'warn', 'fail']),
        suggestedForeground: z.string().optional(),
        suggestedRatio: z.number().optional(),
      }),
    )
    .optional(),
})

type RequestContainer = Awaited<ReturnType<typeof createRequestContainer>>

function deriveScopeOrganizationId(scope: OrganizationScope): string | null {
  if (scope.selectedId) return scope.selectedId
  if (Array.isArray(scope.filterIds) && scope.filterIds.length === 1) return scope.filterIds[0]
  if (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 1) return scope.allowedIds[0]
  return null
}

function buildCommandContext(
  container: RequestContainer,
  auth: NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>,
  req: Request,
  tenantId: string,
  organizationScope: OrganizationScope,
  organizationId: string | null,
): CommandRuntimeContext {
  const organizationIds = Array.isArray(organizationScope.filterIds)
    ? [...organizationScope.filterIds]
    : Array.isArray(organizationScope.allowedIds)
      ? [...organizationScope.allowedIds]
      : organizationId
        ? [organizationId]
        : null
  return {
    container,
    auth,
    organizationScope,
    selectedOrganizationId: organizationId,
    organizationIds,
    tenantId,
    request: req,
  }
}

function attachOperationHeader(res: NextResponse, logEntry: unknown): NextResponse {
  if (!logEntry || typeof logEntry !== 'object') return res
  const entry = logEntry as Record<string, unknown>
  const undoToken = typeof entry.undoToken === 'string' ? entry.undoToken : null
  const id = typeof entry.id === 'string' ? entry.id : null
  const commandId = typeof entry.commandId === 'string' ? entry.commandId : null
  if (!undoToken || !id || !commandId) return res
  const createdAt =
    entry.createdAt instanceof Date
      ? entry.createdAt.toISOString()
      : typeof entry.createdAt === 'string'
        ? entry.createdAt
        : new Date().toISOString()
  res.headers.set(
    'x-om-operation',
    serializeOperationMetadata({
      id,
      undoToken,
      commandId,
      actionLabel: typeof entry.actionLabel === 'string' ? entry.actionLabel : null,
      resourceKind: typeof entry.resourceKind === 'string' ? entry.resourceKind : null,
      resourceId: typeof entry.resourceId === 'string' ? entry.resourceId : null,
      executedAt: createdAt,
    }),
  )
  return res
}

const fieldErrorFallbacks = {
  'branding_profiles.errors.hexColor': 'Enter a 6-digit hex color (#RRGGBB).',
  'branding_profiles.errors.logoPayloadTooLarge': 'Logo payload exceeds the maximum allowed size.',
  'branding_profiles.errors.logoFormat': 'Logo must be a PNG, JPEG, or WebP base64 data URL.',
  'branding_profiles.errors.productNameTooLong': 'Product name must be at most 60 characters.',
}

function isFieldErrorKey(message: string): message is keyof typeof fieldErrorFallbacks {
  return Object.hasOwn(fieldErrorFallbacks, message)
}

function buildFieldErrors(
  error: z.ZodError,
  translate: Awaited<ReturnType<typeof resolveTranslations>>['translate'],
): Record<string, string> {
  const fieldErrors: Record<string, string> = {}
  for (const issue of error.issues) {
    const key = issue.path.length > 0 ? String(issue.path[0]) : '_root'
    if (!fieldErrors[key]) {
      fieldErrors[key] = isFieldErrorKey(issue.message)
        ? translate(issue.message, fieldErrorFallbacks[issue.message])
        : translate('branding_profiles.errors.invalidField', 'Enter a valid value.')
    }
  }
  return fieldErrors
}

async function resolveAuthenticatedScope(req: Request) {
  const { translate } = await resolveTranslations()
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub) {
    return {
      response: NextResponse.json(
        { error: translate('api.errors.unauthorized', 'Unauthorized') },
        { status: 401 },
      ),
    }
  }
  const authTenantId = typeof auth.tenantId === 'string' ? auth.tenantId.trim() : ''
  if (!authTenantId) {
    return {
      response: NextResponse.json(
        { error: translate('api.errors.forbidden', 'Forbidden') },
        { status: 403 },
      ),
    }
  }
  const container = await createRequestContainer()
  const organizationScope = await resolveOrganizationScopeForRequest({
    container,
    auth,
    request: req,
  })
  if (
    !organizationScope.tenantId
    || organizationScope.tenantId !== authTenantId
    || (Array.isArray(organizationScope.allowedIds) && organizationScope.allowedIds.length === 0)
  ) {
    return {
      response: NextResponse.json(
        { error: translate('api.errors.forbidden', 'Forbidden') },
        { status: 403 },
      ),
    }
  }
  if (organizationScope.selectionRejected === true) {
    if (isSelectionRejectedByFeatureScope(organizationScope)) {
      return {
        response: NextResponse.json(
          { error: translate('api.errors.forbidden', 'Forbidden') },
          { status: 403 },
        ),
      }
    }
    const headers = req.method.toUpperCase() === 'GET'
      ? { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE }
      : undefined
    return {
      response: NextResponse.json(
        {
          error: translate(
            'directory.errors.organizationSelectionInvalid',
            'Your selected organization is no longer available. Please re-select an organization and try again.',
          ),
          code: 'organization_selection_invalid',
        },
        { status: 422, ...(headers ? { headers } : {}) },
      ),
    }
  }
  if (isExplicitlyEmptyOrganizationScope(organizationScope)) {
    return {
      response: NextResponse.json(
        { error: translate('api.errors.forbidden', 'Forbidden') },
        { status: 403 },
      ),
    }
  }
  const organizationId = deriveScopeOrganizationId(organizationScope)
  if (
    organizationId !== null
    && (
      (Array.isArray(organizationScope.allowedIds) && !organizationScope.allowedIds.includes(organizationId))
      || (Array.isArray(organizationScope.filterIds) && !organizationScope.filterIds.includes(organizationId))
    )
  ) {
    return {
      response: NextResponse.json(
        { error: translate('api.errors.forbidden', 'Forbidden') },
        { status: 403 },
      ),
    }
  }
  return {
    auth,
    tenantId: organizationScope.tenantId,
    organizationId,
    organizationScope,
    container,
    translate,
  }
}

async function readBoundedJsonBody(req: Request): Promise<
  | { ok: true; data: unknown }
  | { ok: false; status: 413 | 422 }
> {
  try {
    const bytes = await readBoundedRequestBytes(req, {
      maxBytes: MAX_PROFILE_REQUEST_BYTES,
      awaitCancellation: false,
    })
    return { ok: true, data: JSON.parse(new TextDecoder().decode(bytes)) }
  } catch (error) {
    return { ok: false, status: error instanceof WebhookBodyTooLargeError ? 413 : 422 }
  }
}

export async function GET(req: Request) {
  const resolved = await resolveAuthenticatedScope(req)
  if ('response' in resolved) return resolved.response

  try {
    const em = resolved.container.resolve('em') as EntityManager
    const profile = await findOneWithDecryption(
      em,
      BrandingProfile,
      { tenantId: resolved.tenantId, deletedAt: null, isActive: true },
      {},
      { tenantId: resolved.tenantId },
    )

    const defaults = {
      productName: resolved.translate('appShell.productName', 'Open Mercato'),
    }

    if (!profile) {
      return NextResponse.json({ profile: null, defaults })
    }

    const assetIds = [profile.logoLightAssetId, profile.logoDarkAssetId].filter(
      (id): id is string => typeof id === 'string' && id.length > 0,
    )
    const assetsById = new Map<string, Pick<BrandingLogoAsset, 'id' | 'sha256' | 'byteSize' | 'mimeType'>>()
    if (assetIds.length > 0) {
      const assets = await findWithDecryption(
        em,
        BrandingLogoAsset,
        { id: { $in: assetIds }, tenantId: resolved.tenantId },
        { fields: ['id', 'sha256', 'byteSize', 'mimeType'] },
        { tenantId: resolved.tenantId },
      )
      for (const asset of assets) {
        assetsById.set(String(asset.id), asset)
      }
    }

    const serialized = serializeBrandingProfileResponse(profile, {
      light: profile.logoLightAssetId ? assetsById.get(profile.logoLightAssetId) ?? null : null,
      dark: profile.logoDarkAssetId ? assetsById.get(profile.logoDarkAssetId) ?? null : null,
    })

    return NextResponse.json({ profile: serialized, defaults })
  } catch (err) {
    getTelemetryRuntime()?.reportError(err, {
      module: 'branding_profiles',
      code: 'branding_profiles.api_get_failed',
    })
    logger.error('Failed to load tenant branding profile', { err })
    return NextResponse.json(
      { error: resolved.translate('branding_profiles.errors.loadFailed', 'Failed to load branding profile.') },
      { status: 500 },
    )
  }
}

export async function PUT(req: Request) {
  const resolved = await resolveAuthenticatedScope(req)
  if ('response' in resolved) return resolved.response

  try {
    await requireTenantWideWriteAccess({
      container: resolved.container,
      userId: resolved.auth.sub,
      tenantId: resolved.tenantId,
      features: ['branding_profiles.manage'],
    })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status, ...(err.headers ? { headers: err.headers } : {}) })
    }
    throw err
  }

  const bodyResult = await readBoundedJsonBody(req)
  if (!bodyResult.ok) {
    const error = bodyResult.status === 413
      ? resolved.translate('branding_profiles.errors.payloadTooLarge', 'Request body exceeds the 1 MB limit.')
      : resolved.translate('branding_profiles.errors.invalidPayload', 'Invalid branding profile payload.')
    return NextResponse.json({ error }, { status: bodyResult.status })
  }

  const parsed = profileUpsertSchema.safeParse(bodyResult.data)
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: resolved.translate('branding_profiles.errors.invalidPayload', 'Invalid branding profile payload.'),
        fieldErrors: buildFieldErrors(parsed.error, resolved.translate),
      },
      { status: 422 },
    )
  }

  try {
    const em = resolved.container.resolve('em') as EntityManager
    const existing = await findOneWithDecryption(
      em,
      BrandingProfile,
      { tenantId: resolved.tenantId, deletedAt: null },
      {},
      { tenantId: resolved.tenantId },
    )

    if (existing) {
      await enforceCommandOptimisticLockWithGuards(resolved.container, {
        resourceKind: 'branding_profiles.profile',
        resourceId: String(existing.id),
        current: existing.updatedAt,
        request: req,
      })
    } else {
      enforceRecordGoneIsConflict({
        resourceKind: 'branding_profiles.profile',
        resourceId: resolved.tenantId,
        request: req,
      })
    }

    let payload: ProfileUpsertInput = parsed.data
    const guardResult = await runRouteMutationGuards({
      container: resolved.container,
      req,
      auth: {
        userId: resolved.auth.sub,
        tenantId: resolved.tenantId,
        organizationId: resolved.organizationId,
        organizationScope: resolved.organizationScope,
      },
      input: {
        resourceKind: 'branding_profiles.profile',
        resourceId: existing ? String(existing.id) : null,
        operation: existing ? 'update' : 'create',
        mutationPayload: payload as unknown as Record<string, unknown>,
      },
    })
    if (!guardResult.ok) {
      return guardResult.response
    }
    if (guardResult.modifiedPayload) {
      const reparsed = profileUpsertSchema.safeParse(guardResult.modifiedPayload)
      if (!reparsed.success) {
        return NextResponse.json(
          {
            error: resolved.translate('branding_profiles.errors.invalidPayload', 'Invalid branding profile payload.'),
            fieldErrors: buildFieldErrors(reparsed.error, resolved.translate),
          },
          { status: 422 },
        )
      }
      payload = reparsed.data
    }

    const commandBus = resolved.container.resolve('commandBus') as CommandBus
    const ctx = buildCommandContext(
      resolved.container,
      resolved.auth,
      req,
      resolved.tenantId,
      resolved.organizationScope,
      resolved.organizationId,
    )
    const { result, logEntry } = await commandBus.execute<
      SaveBrandingProfileInput,
      SaveBrandingProfileResult
    >('branding_profiles.profile.save', {
      input: {
        tenantId: resolved.tenantId,
        ...payload,
      },
      ctx,
    })

    await guardResult.runAfterSuccess(result.profile.id)

    const response = NextResponse.json({ profile: result.profile }, { status: 200 })
    return attachOperationHeader(response, logEntry)
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status, ...(err.headers ? { headers: err.headers } : {}) })
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    getTelemetryRuntime()?.reportError(err, {
      module: 'branding_profiles',
      code: 'branding_profiles.api_save_failed',
    })
    logger.error('Failed to save tenant branding profile', { err })
    return NextResponse.json(
      { error: resolved.translate('branding_profiles.errors.saveFailed', 'Failed to save branding profile.') },
      { status: 500 },
    )
  }
}

export async function DELETE(req: Request) {
  const resolved = await resolveAuthenticatedScope(req)
  if ('response' in resolved) return resolved.response

  try {
    await requireTenantWideWriteAccess({
      container: resolved.container,
      userId: resolved.auth.sub,
      tenantId: resolved.tenantId,
      features: ['branding_profiles.manage'],
    })
    const em = resolved.container.resolve('em') as EntityManager
    const existing = await findOneWithDecryption(
      em,
      BrandingProfile,
      { tenantId: resolved.tenantId, deletedAt: null },
      {},
      { tenantId: resolved.tenantId },
    )

    if (existing) {
      await enforceCommandOptimisticLockWithGuards(resolved.container, {
        resourceKind: 'branding_profiles.profile',
        resourceId: String(existing.id),
        current: existing.updatedAt,
        request: req,
      })
    } else {
      enforceRecordGoneIsConflict({
        resourceKind: 'branding_profiles.profile',
        resourceId: resolved.tenantId,
        request: req,
      })
    }

    const guardResult = await runRouteMutationGuards({
      container: resolved.container,
      req,
      auth: {
        userId: resolved.auth.sub,
        tenantId: resolved.tenantId,
        organizationId: resolved.organizationId,
        organizationScope: resolved.organizationScope,
      },
      input: {
        resourceKind: 'branding_profiles.profile',
        resourceId: existing ? String(existing.id) : null,
        operation: 'delete',
        mutationPayload: null,
      },
    })
    if (!guardResult.ok) {
      return guardResult.response
    }

    const commandBus = resolved.container.resolve('commandBus') as CommandBus
    const ctx = buildCommandContext(
      resolved.container,
      resolved.auth,
      req,
      resolved.tenantId,
      resolved.organizationScope,
      resolved.organizationId,
    )
    const { result, logEntry } = await commandBus.execute<
      ResetBrandingProfileInput,
      ResetBrandingProfileResult
    >('branding_profiles.profile.reset', {
      input: { tenantId: resolved.tenantId },
      ctx,
    })

    await guardResult.runAfterSuccess(result.profileId ?? existing?.id ?? '')

    const response = NextResponse.json({ ok: true as const }, { status: 200 })
    return attachOperationHeader(response, logEntry)
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status, ...(err.headers ? { headers: err.headers } : {}) })
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    getTelemetryRuntime()?.reportError(err, {
      module: 'branding_profiles',
      code: 'branding_profiles.api_reset_failed',
    })
    logger.error('Failed to reset tenant branding profile', { err })
    return NextResponse.json(
      { error: resolved.translate('branding_profiles.errors.resetFailed', 'Failed to reset branding profile.') },
      { status: 500 },
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Branding Profiles',
  summary: 'Per-tenant branding profile',
  methods: {
    GET: {
      summary: 'Read the active branding profile for the current tenant',
      description: 'Returns the active per-tenant branding profile (or null) along with platform default metadata.',
      responses: [
        { status: 200, description: 'Tenant branding profile', schema: profileGetResponseSchema },
      ],
      errors: [
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
      ],
    },
    PUT: {
      summary: 'Create or update the branding profile for the current tenant',
      description: 'Validates WCAG contrast and raster logos, derives the CSS token set, persists write-once logo assets, and invalidates branding and nav caches.',
      requestBody: {
        contentType: 'application/json',
        schema: profileUpsertSchema,
      },
      responses: [
        { status: 200, description: 'Saved branding profile', schema: profilePutResponseSchema },
      ],
      errors: [
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 409, description: 'Optimistic lock conflict', schema: errorSchema },
        { status: 413, description: 'Payload exceeds 1 MB', schema: errorSchema },
        { status: 422, description: 'Validation, logo, WCAG contrast, or invalid organization selection', schema: errorSchema },
      ],
    },
    DELETE: {
      summary: 'Reset the current tenant branding profile to platform defaults',
      description: 'Soft-deletes the active branding profile (undoable) and invalidates branding and nav caches.',
      responses: [
        { status: 200, description: 'Branding profile reset', schema: profileDeleteResponseSchema },
      ],
      errors: [
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 409, description: 'Optimistic lock conflict', schema: errorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
      ],
    },
  },
}
