import { NextResponse } from 'next/server'
import { z } from 'zod'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi/types'
import { CheckoutSession, CheckoutSessionEvent } from '../../../data/entities'
import { checkoutSessionNotFoundResponse, toCheckoutSessionErrorResponse } from '../../../lib/sessionRouteErrors'
import { toCheckoutSessionView } from '../../../lib/sessionView'
import { requireAdminContext, userHasCheckoutFeature } from '../../helpers'
import { checkoutTag } from '../../openapi'
import { checkoutSessionDetailDocSchema, checkoutSessionErrorDocSchema } from '../openapi'

const CHECKOUT_SESSION_EVENTS_LIMIT = 500

const sessionIdSchema = z.uuid()

export const metadata = {
  path: '/checkout/sessions/[id]',
  GET: { requireAuth: true, requireFeatures: ['checkout.sessions.view'] },
}

/** §9.0 Admin detail: the session and its event log, oldest first; payloads are stored redacted. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> | { id: string } }) {
  try {
    const { auth, container, em } = await requireAdminContext(req)
    const parsedId = sessionIdSchema.safeParse((await params).id)
    if (!parsedId.success) return checkoutSessionNotFoundResponse()
    const scope = { tenantId: auth.tenantId, organizationId: auth.orgId }
    const session = await findOneWithDecryption(
      em,
      CheckoutSession,
      { id: parsedId.data, ...scope, deletedAt: null },
      undefined,
      scope,
    )
    if (!session) return checkoutSessionNotFoundResponse()
    const canViewPii = await userHasCheckoutFeature(container, auth, 'checkout.viewPii')
    const events = await findWithDecryption(
      em,
      CheckoutSessionEvent,
      { sessionId: session.id, ...scope },
      { orderBy: { createdAt: 'asc', id: 'asc' }, limit: CHECKOUT_SESSION_EVENTS_LIMIT },
      scope,
    )
    return NextResponse.json({
      session: toCheckoutSessionView(session, { includePii: canViewPii }),
      events: events.map((event) => ({
        id: event.id,
        kind: event.kind,
        actor: event.actor,
        payload: event.payload ?? null,
        createdAt: event.createdAt.toISOString(),
      })),
      canViewPii,
    })
  } catch (error) {
    return toCheckoutSessionErrorResponse(error)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: checkoutTag,
  summary: 'Checkout session detail',
  methods: {
    GET: {
      summary: 'Read a checkout session and its events',
      description: `Events are ordered oldest first, at most ${CHECKOUT_SESSION_EVENTS_LIMIT}. Contact and address fields are null without \`checkout.viewPii\`.`,
      responses: [{ status: 200, description: 'The session and its events', schema: checkoutSessionDetailDocSchema }],
      errors: [
        { status: 401, description: 'Not signed in' },
        { status: 403, description: 'Missing checkout.sessions.view' },
        { status: 404, description: 'No session with this id in the selected organization', schema: checkoutSessionErrorDocSchema },
      ],
    },
  },
}
