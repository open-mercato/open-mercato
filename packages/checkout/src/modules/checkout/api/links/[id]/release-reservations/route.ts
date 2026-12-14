import { NextResponse } from 'next/server'
import { z } from 'zod'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  attachOperationMetadataHeader,
  buildCommandRuntimeContext,
  handleCheckoutRouteError,
  requireAdminContext,
  userHasCheckoutFeature,
} from '../../../helpers'
import { checkoutTag } from '../../../openapi'

const releaseReservationsResponseSchema = z.object({
  ok: z.literal(true),
  releasedCount: z.number().int().nonnegative(),
  activeReservationCount: z.number().int().nonnegative(),
  isLocked: z.boolean(),
})

const errorResponseSchema = z.object({
  error: z.string(),
})

export const metadata = {
  path: '/checkout/links/[id]/release-reservations',
  POST: { requireAuth: true, requireFeatures: ['checkout.edit'] },
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> | { id: string } },
) {
  try {
    const { auth, container, commandBus } = await requireAdminContext(req)
    const tenantId = auth.tenantId
    const organizationId = auth.orgId
    if (!tenantId || !organizationId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    const allowed = await userHasCheckoutFeature(container, auth, 'checkout.edit')
    if (!allowed) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }
    const resolvedParams = await params
    const guardResult = await runRouteMutationGuards({
      container,
      req,
      auth: {
        userId: auth.sub,
        tenantId,
        organizationId,
      },
      input: {
        resourceKind: 'checkout.link',
        resourceId: resolvedParams.id,
        operation: 'update',
        mutationPayload: { id: resolvedParams.id },
      },
    })
    if (!guardResult.ok) return guardResult.response

    const { result, logEntry } = await commandBus.execute<
      Record<string, unknown>,
      { ok: true; releasedCount: number; activeReservationCount: number; isLocked: boolean }
    >('checkout.link.releaseReservations', {
      input: { id: resolvedParams.id },
      ctx: buildCommandRuntimeContext(req, container, auth),
    })

    await guardResult.runAfterSuccess(resolvedParams.id)

    return attachOperationMetadataHeader(
      NextResponse.json(result),
      logEntry,
      { resourceKind: 'checkout.link', resourceId: resolvedParams.id },
    )
  } catch (error) {
    return handleCheckoutRouteError(error)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: checkoutTag,
  summary: 'Release unpaid checkout link reservations',
  methods: {
    POST: {
      summary: 'Expire unpaid pending reservations and unlock pay link',
      description:
        'Staff-only endpoint that expires unpaid pending reservations for a pay link, cancels unpaid gateway sessions best-effort, decrements activeReservationCount, and unlocks the link when no active reservations remain. Completed transactions are never modified.',
      responses: [
        {
          status: 200,
          description: 'Unpaid reservations released',
          schema: releaseReservationsResponseSchema,
        },
      ],
      errors: [
        { status: 401, description: 'Unauthorized', schema: errorResponseSchema },
        { status: 403, description: 'Forbidden', schema: errorResponseSchema },
        { status: 404, description: 'Link not found', schema: errorResponseSchema },
        { status: 409, description: 'Optimistic lock conflict', schema: errorResponseSchema },
      ],
    },
  },
}

export default POST
