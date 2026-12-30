import type { EntityManager } from '@mikro-orm/postgresql'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { toHeaderLabel } from '@open-mercato/shared/lib/crud/exporters'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isOrganizationReadAccessAllowed } from '@open-mercato/core/modules/directory/utils/organizationScopeGuard'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { E } from '#generated/entities.ids.generated'
import { UserDevice } from '../../../data/entities'
import {
  registerDeviceAdminSchema,
  registerDeviceCommandSchema,
  type RegisterDeviceCommandInput,
} from '../../../data/validators'
import {
  assertDeviceAdminCanTargetUser,
  resolveAdminDeviceRegistrationOrganizationId,
  resolveDeviceActorUserId,
  resolveDeviceAdminOrganizationScope,
} from '../../auth'
import { createDevicesCrudOpenApi, createPagedListResponseSchema } from '../../openapi'
import {
  deviceListSchema,
  deviceListFields,
  deviceListSortFieldMap,
  deviceListItemSchema,
  deviceExportColumnFields,
  transformDeviceListItem,
} from '../../deviceList'
import { executeRegister, type DeviceMutationContext } from '../../deviceOps'

const logger = createLogger('devices')

// Admin device administration: cross-user listing + register-on-behalf-of-user. Gated by devices.admin.
// Self-serve registration/listing stays on /api/devices (scoped to the acting user).
const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['devices.admin'] },
  POST: { requireAuth: true, requireFeatures: ['devices.admin'] },
}

export const metadata = routeMetadata

const crud = makeCrudRoute({
  metadata: routeMetadata,
  orm: {
    entity: UserDevice,
    idField: 'id',
    // organization_id stays nullable, but scoping follows the standard org-scoped pattern: the factory
    // auto-filters by the caller's organization scope (null-aware in the query engine). Unrestricted
    // admins see the whole tenant including null-org rows; org-restricted admins see only their orgs.
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  indexer: { entityType: E.devices.user_device },
  // Same cache resource tag as the self route + commands, so any device write busts both list caches.
  events: { module: 'devices', entity: 'user_device' },
  list: {
    schema: deviceListSchema,
    entityId: E.devices.user_device,
    fields: deviceListFields,
    sortFieldMap: deviceListSortFieldMap,
    // The query engine projects raw column names; expose them in camelCase like every other module.
    transformItem: transformDeviceListItem,
    // Without an explicit column set the factory's default export spreads each item, so the deprecated
    // snake_case aliases would double every column in the CSV/JSON/XML export.
    export: { columns: deviceExportColumnFields.map((field) => ({ field, header: toHeaderLabel(field) })) },
    // Tenant + org scope is enforced by the factory (orm.tenantField + orm.orgField); only the optional
    // userId/platform narrowing is left to do here.
    buildFilters: async (query) => {
      const filters: Record<string, unknown> = {}
      if (query.userId) filters.user_id = { $eq: query.userId }
      if (query.platform) filters.platform = { $eq: query.platform }
      return filters
    },
  },
})

export const GET = crud.GET

export async function POST(req: Request) {
  const { translate } = await resolveTranslations()
  try {
    const container = await createRequestContainer()
    const auth = await getAuthFromRequest(req)
    const actorUserId = resolveDeviceActorUserId(auth)
    if (!auth || !auth.tenantId || !actorUserId) {
      return NextResponse.json({ error: translate('devices.errors.unauthorized', 'Unauthorized') }, { status: 401 })
    }

    const { scope, organizationId: scopeOrganizationId, tenantId } = await resolveDeviceAdminOrganizationScope({
      container,
      auth,
      request: req,
    })
    if (!isOrganizationReadAccessAllowed({ scope, auth, organizationId: scopeOrganizationId })) {
      return NextResponse.json({ error: translate('devices.errors.forbidden', 'Access denied') }, { status: 403 })
    }
    const body = registerDeviceAdminSchema.parse(await readJsonSafe(req, {}))

    // Validate the on-behalf-of target before registering. `body.userId` is caller-supplied, and the
    // fan-out delivers by `(tenant, org, user)` — so without this an admin could register their OWN push
    // token under an arbitrary `userId` (even a non-existent or cross-tenant one) and start receiving that
    // user's notifications. Require a real, active user in the admin's tenant who is also within the
    // admin's organization scope (org-restricted admins cannot reach users in orgs they can't access).
    // Only non-encrypted columns are selected, so no decryption is needed.
    const em = container.resolve('em') as EntityManager
    const targetUser = await em.findOne(
      User,
      { id: body.userId, tenantId, deletedAt: null },
      { fields: ['id', 'organizationId'] },
    )
    if (!targetUser) {
      return NextResponse.json(
        { error: translate('devices.errors.user_not_found', 'Target user not found in this tenant') },
        { status: 400 },
      )
    }
    if (!isOrganizationReadAccessAllowed({ scope, auth, organizationId: targetUser.organizationId ?? null })) {
      return NextResponse.json({ error: translate('devices.errors.forbidden', 'Access denied') }, { status: 403 })
    }
    await assertDeviceAdminCanTargetUser({
      container,
      auth,
      actorUserId,
      targetUserId: body.userId,
      tenantId,
      organizationId: scopeOrganizationId,
    })

    const organizationId = await resolveAdminDeviceRegistrationOrganizationId({
      em,
      scope,
      auth,
      tenantId,
      scopeOrganizationId,
      targetUserId: body.userId,
      targetUserOrganizationId: targetUser.organizationId ?? null,
      deviceId: body.deviceId,
    })

    // Register is an idempotent upsert keyed per (tenant, org, user, device). organizationId is the
    // verified registration organization (concrete selected scope, existing device's unique org key
    // when re-registering from All organizations, or the target user's verified organization).
    const commandInput = registerDeviceCommandSchema.parse({
      ...body,
      tenantId,
      organizationId,
      userId: body.userId,
    } satisfies RegisterDeviceCommandInput)

    // actorUserId is the admin (for the mutation guard/audit); the device is owned by body.userId.
    const mctx: DeviceMutationContext = { container, auth, scope, organizationId, actorUserId, request: req }
    return await executeRegister(mctx, commandInput)
  } catch (err) {
    if (err instanceof z.ZodError) {
      return NextResponse.json(
        { error: translate('devices.errors.invalid_payload', 'Invalid device payload'), details: err.flatten() },
        { status: 400 },
      )
    }
    if (isCrudHttpError(err) && (err.body as { code?: string } | undefined)?.code === 'device_already_registered') {
      return NextResponse.json(
        { error: translate('devices.errors.already_registered', 'This device is already registered') },
        { status: 409 },
      )
    }
    if (isCrudHttpError(err)) {
      return NextResponse.json(
        err.body,
        { status: err.status, ...(err.headers ? { headers: err.headers } : {}) },
      )
    }
    logger.error('devices.admin.POST failed', { err })
    return NextResponse.json(
      { error: translate('devices.errors.register_failed', 'Failed to register device') },
      { status: 500 },
    )
  }
}

const registerResponseSchema = z.object({
  id: z.string().uuid(),
  deviceId: z.string(),
  revived: z.boolean(),
})

const registerErrorResponseSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
})

const registerBadRequestResponseSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
  fields: z.array(z.string()).optional(),
  details: z.unknown().optional(),
})

const baseOpenApi: OpenApiRouteDoc = createDevicesCrudOpenApi({
  resourceName: 'Device (admin)',
  pluralName: 'Devices (admin)',
  querySchema: deviceListSchema,
  listResponseSchema: createPagedListResponseSchema(deviceListItemSchema),
  create: {
    schema: registerDeviceAdminSchema,
    responseSchema: registerResponseSchema,
    description: 'Admin: register (idempotently upsert) a device on behalf of any user in the tenant.',
    errors: [
      { status: 401, description: 'Unauthorized', schema: registerErrorResponseSchema },
      {
        status: 403,
        description:
          'Missing devices.admin, empty or ambiguous restricted organization scope, target user outside organization scope, or a super administrator targeted by a non-super-admin',
        schema: registerErrorResponseSchema,
      },
      { status: 409, description: 'Concurrent registration conflict', schema: registerErrorResponseSchema },
      {
        status: 422,
        description: 'Selected organization is no longer available',
        schema: registerErrorResponseSchema,
      },
    ],
  },
})

export const openApi: OpenApiRouteDoc = {
  ...baseOpenApi,
  methods: {
    ...baseOpenApi.methods,
    POST: baseOpenApi.methods?.POST
      ? {
          ...baseOpenApi.methods.POST,
          errors: [
            ...(baseOpenApi.methods.POST.errors ?? []).filter((entry) => entry.status !== 400),
            {
              status: 400,
              description:
                'Invalid payload, write-guard violation, target user not found in this tenant, or ambiguous registration requiring a concrete organization selection',
              schema: registerBadRequestResponseSchema,
            },
          ],
        }
      : undefined,
  },
}
