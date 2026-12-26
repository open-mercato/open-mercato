import type { ZodError } from 'zod'
import { NextResponse } from 'next/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { AdvisoryLockUnavailableError } from '@open-mercato/shared/lib/db/advisoryLock'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import {
  isCarrierShipmentNotFoundError,
  isShipmentCancelInProgressError,
  type ShippingCarrierService,
} from '../../lib/shipping-service'
import { isShipmentCancelNotAllowedError } from '../../lib/status-sync'
import { shippingCarrierUpstreamErrorResponse } from '../../lib/upstream-error-response'
import { cancelShipmentSchema } from '../../data/validators'
import { shippingCarriersTag } from '../openapi'

const logger = createLogger('shipping_carriers')

function resolveGuardUserId(auth: {
  sub?: string | null
  userId?: string | null
  keyId?: string | null
}): string {
  if (typeof auth.sub === 'string' && auth.sub.trim().length > 0) return auth.sub
  if (typeof auth.userId === 'string' && auth.userId.trim().length > 0) return auth.userId
  if (typeof auth.keyId === 'string' && auth.keyId.trim().length > 0) return auth.keyId
  return 'system'
}

export const metadata = {
  path: '/shipping-carriers/cancel',
  POST: { requireAuth: true, requireFeatures: ['shipping_carriers.manage'] },
}

function invalidPayloadResponse(error: ZodError) {
  return NextResponse.json({ error: 'Invalid payload', details: error.flatten() }, { status: 422 })
}

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId || !auth.orgId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const payload = await readJsonSafe<unknown>(req)
  const parsed = cancelShipmentSchema.safeParse(payload)
  if (!parsed.success) return invalidPayloadResponse(parsed.error)
  const container = await createRequestContainer()
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  if (!organizationId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }
  const guardUserId = resolveGuardUserId(auth)
  const guardResult = await runRouteMutationGuards({
    container,
    req,
    auth: {
      tenantId: auth.tenantId,
      organizationId,
      userId: guardUserId,
    },
    input: {
      resourceKind: 'shipping_carriers.shipment',
      resourceId: parsed.data.shipmentId,
      operation: 'custom',
      mutationPayload: parsed.data as Record<string, unknown>,
    },
    legacyOperation: 'custom',
  })
  if (!guardResult.ok) {
    return guardResult.response
  }
  if (guardResult.modifiedPayload) {
    const updated = cancelShipmentSchema.safeParse({
      ...guardResult.modifiedPayload,
      shipmentId: parsed.data.shipmentId,
    })
    if (!updated.success) return invalidPayloadResponse(updated.error)
    parsed.data = updated.data
  }

  const service = container.resolve('shippingCarrierService') as ShippingCarrierService
  try {
    const result = await service.cancelShipment({
      ...parsed.data,
      organizationId,
      tenantId: auth.tenantId,
    })

    await guardResult.runAfterSuccess()

    return NextResponse.json(result)
  } catch (error: unknown) {
    if (isShipmentCancelInProgressError(error)) {
      const { translate } = await resolveTranslations()
      return NextResponse.json(
        {
          error: translate('shipping_carriers.errors.cancelInProgress', 'Shipment cancellation is already in progress'),
          code: 'cancel_in_progress',
        },
        { status: 409 },
      )
    }
    if (isShipmentCancelNotAllowedError(error)) {
      return NextResponse.json({ error: error.message }, { status: 422 })
    }
    if (isCarrierShipmentNotFoundError(error)) {
      const { translate } = await resolveTranslations()
      return NextResponse.json({ error: translate('shipping_carriers.errors.shipmentNotFound', 'Shipment not found') }, { status: 404 })
    }
    if (error instanceof AdvisoryLockUnavailableError) {
      const code = error.reason === 'commit_unknown'
        ? 'shipping_carriers.cancel_lock_commit_unknown'
        : 'shipping_carriers.cancel_lock_transient_db'
      logger.error('Cancel lock unavailable', { routeId: 'cancel.post', reason: error.reason, err: error })
      getTelemetryRuntime()?.reportError(error, {
        module: 'shipping_carriers',
        code,
        attributes: { routeId: 'cancel.post', reason: error.reason },
      })
      const { translate } = await resolveTranslations()
      if (error.reason === 'commit_unknown') {
        return NextResponse.json({ error: translate('api.errors.internal', 'Internal server error') }, { status: 500 })
      }
      return NextResponse.json(
        { error: translate('api.errors.serviceUnavailable', 'Service temporarily unavailable. Please try again in a moment.') },
        { status: 503 },
      )
    }
    return shippingCarrierUpstreamErrorResponse('cancel.post', error)
  }
}

export const openApi = {
  tags: [shippingCarriersTag],
  summary: 'Cancel shipment',
  methods: {
    POST: {
      summary: 'Cancel shipment',
      tags: [shippingCarriersTag],
      responses: [
        { status: 200, description: 'Shipment cancelled' },
        { status: 404, description: 'Shipment not found' },
        { status: 409, description: 'Another cancellation request for this shipment is already in progress' },
        { status: 422, description: 'Validation failed, unknown shipping provider, or shipment cannot be cancelled in its current status' },
        { status: 500, description: 'Internal error while committing shipment cancellation' },
        { status: 502, description: 'Provider upstream error' },
        { status: 503, description: 'Cancellation lock temporarily unavailable' },
      ],
    },
  },
}
