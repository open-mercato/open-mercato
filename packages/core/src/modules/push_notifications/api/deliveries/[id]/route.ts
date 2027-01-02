import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { logCrudAccess } from '@open-mercato/shared/lib/crud/factory'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { PushNotificationDelivery } from '../../../data/entities'
import { deliveryDetailItemSchema } from '../../../data/validators'
import {
  buildAuthorizedOrganizationReadWhere,
  buildCrudErrorResponse,
  isOrganizationRecordReadable,
  normalizeScopeId,
  resolveAuthorizedMultiOrgScope,
} from '../../../lib/authorizedOrgScope'

const logger = createLogger('push_notifications')

// Read-only detail for a single push delivery row (admin observability).
export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['push_notifications.view_deliveries'] },
}

const paramsSchema = z.object({ id: z.string().uuid() })

function serializeDelivery(delivery: PushNotificationDelivery) {
  const providerResponse = delivery.providerResponse ? { ...delivery.providerResponse } : null
  if (providerResponse) delete providerResponse.sentTokenGeneration
  return {
    id: delivery.id,
    tenant_id: delivery.tenantId,
    organization_id: delivery.organizationId ?? null,
    notification_id: delivery.notificationId ?? null,
    notification_type_id: delivery.notificationTypeId,
    user_device_id: delivery.userDeviceId,
    user_id: delivery.userId,
    provider: delivery.provider,
    token_snapshot: delivery.tokenSnapshot,
    status: delivery.status,
    attempts: delivery.attempts,
    last_error: delivery.lastError ?? null,
    payload: delivery.payload ?? null,
    provider_response: providerResponse,
    created_at: delivery.createdAt ? delivery.createdAt.toISOString() : null,
    sent_at: delivery.sentAt ? delivery.sentAt.toISOString() : null,
    next_retry_at: delivery.nextRetryAt ? delivery.nextRetryAt.toISOString() : null,
    updated_at: delivery.updatedAt ? delivery.updatedAt.toISOString() : null,
  }
}

export async function GET(req: Request, { params }: { params: { id: string } }) {
  const { translate } = await resolveTranslations()
  try {
    const container = await createRequestContainer()
    const auth = await getAuthFromRequest(req)
    if (!auth || !normalizeScopeId(auth.sub) || (!isSuperAdminAuth(auth) && !normalizeScopeId(auth.tenantId))) {
      return NextResponse.json({ error: translate('push_notifications.errors.unauthorized', 'Unauthorized') }, { status: 401 })
    }
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const resolved = resolveAuthorizedMultiOrgScope({
      scope,
      auth,
      request: req,
      translate,
    })
    const parsedParams = paramsSchema.safeParse({ id: params.id })
    if (!parsedParams.success) {
      return NextResponse.json({ error: translate('push_notifications.errors.invalid_id', 'Invalid delivery id') }, { status: 400 })
    }
    const em = container.resolve('em') as EntityManager
    const where = buildAuthorizedOrganizationReadWhere<PushNotificationDelivery>(parsedParams.data.id, resolved, req)
    const decryptOrganizationId = resolved.selectedOrganizationId
      ?? (resolved.organizationIds?.length === 1 ? resolved.organizationIds[0] : null)
    // Fail-closed org read scoping in the query itself: apply the resolved organization predicate
    // via the shared scoped read helper so out-of-scope rows are never loaded and return the same
    // 404 response as missing records (no existence oracle).
    const delivery = await findOneWithDecryption(
      em,
      PushNotificationDelivery,
      where,
      undefined,
      { tenantId: resolved.tenantId, organizationId: decryptOrganizationId },
    )
    if (!delivery || !isOrganizationRecordReadable(resolved, delivery.organizationId ?? null, req)) {
      return NextResponse.json({ error: translate('push_notifications.errors.not_found', 'Delivery not found') }, { status: 404 })
    }
    const item = serializeDelivery(delivery)
    // Audit the read: this hand-rolled detail route bypasses makeCrudRoute (which logs list reads
    // for free), and it exposes per-user delivery detail (user/device ids, payload). Mirrors the
    // other hand-rolled core read routes (directory tenants/orgs, auth roles/users, feature_toggles).
    await logCrudAccess({
      container,
      auth: resolved.scopedAuth,
      request: req,
      items: [item],
      idField: 'id',
      resourceKind: 'push_notifications.push_notification_delivery',
      organizationId: delivery.organizationId ?? null,
      tenantId: resolved.tenantId,
      accessType: 'read:item',
    })
    return NextResponse.json({ item })
  } catch (err) {
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err, translate)
    logger.error('push_notifications.deliveries.GET failed', { err })
    return NextResponse.json({ error: translate('push_notifications.errors.server_error', 'Something went wrong') }, { status: 500 })
  }
}

const errorResponseSchema = z.object({ error: z.string(), code: z.string().optional() })
const detailResponseSchema = z.object({ item: deliveryDetailItemSchema })

export const openApi: OpenApiRouteDoc = {
  tag: 'PushNotifications',
  summary: 'Read a single push delivery log row',
  pathParams: paramsSchema,
  methods: {
    GET: {
      summary: 'Get a push delivery',
      description: 'Admin: fetch a single push delivery row (payload + provider response; no full push token).',
      responses: [{ status: 200, description: 'Push delivery', schema: detailResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid id or organization scope required', schema: errorResponseSchema },
        { status: 401, description: 'Unauthorized', schema: errorResponseSchema },
        { status: 403, description: 'Missing push_notifications.view_deliveries or unauthorized organization scope', schema: errorResponseSchema },
        { status: 404, description: 'Delivery not found', schema: errorResponseSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: errorResponseSchema },
      ],
    },
  },
}
