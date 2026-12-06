import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { invitationAcceptSchema } from '@open-mercato/core/modules/customer_accounts/data/validators'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { runWithDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { lockAuthorizationState } from '@open-mercato/core/modules/auth/lib/authorizationStateLocks'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import {
  CustomerInvitationService,
  isCustomerInvitationEmailConflictError,
} from '@open-mercato/core/modules/customer_accounts/services/customerInvitationService'
import { CustomerSessionService } from '@open-mercato/core/modules/customer_accounts/services/customerSessionService'
import { CustomerRbacService } from '@open-mercato/core/modules/customer_accounts/services/customerRbacService'
import { emitCustomerAccountsEvent } from '@open-mercato/core/modules/customer_accounts/events'
import { getClientIp } from '@open-mercato/shared/lib/ratelimit/helpers'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isCrossSiteBrowserRequest } from '@open-mercato/shared/lib/url'
import { requireCustomerPortalEnabled } from '@open-mercato/core/modules/customer_accounts/lib/portalAccess'

export const metadata: { path?: string; requireAuth?: boolean } = { requireAuth: false }

export async function POST(req: Request) {
  if (isCrossSiteBrowserRequest(req)) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ ok: false, error: translate('customer_accounts.errors.crossSiteRequest', 'This sign-in request did not come from this application. Open the sign-in page and try again.') }, { status: 403 })
  }
  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ ok: false, error: 'Invalid request body' }, { status: 400 })
  }

  const parsed = invitationAcceptSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: 'Validation failed', details: parsed.error.flatten().fieldErrors }, { status: 400 })
  }

  const container = await createRequestContainer()
  const customerInvitationService = container.resolve('customerInvitationService') as CustomerInvitationService

  let result: Awaited<ReturnType<typeof customerInvitationService.acceptInvitation>>
  try {
    result = await customerInvitationService.acceptInvitation(
      parsed.data.token,
      parsed.data.password,
      parsed.data.displayName,
      async (inviterUserId, scope, transactionEm) => {
        if (!transactionEm) return false
        try {
          await lockAuthorizationState(transactionEm, { userIds: [inviterUserId] })
        } catch (error) {
          if (isCrudHttpError(error) && error.status === 409) return false
          throw error
        }
        const inviter = await findOneWithDecryption(
          transactionEm,
          User,
          { id: inviterUserId, deletedAt: null, isConfirmed: true },
          { fields: ['id'], refresh: true },
        )
        return !!inviter && await container.resolve<RbacService>('rbacService').userHasAllFeaturesWithEntityManager(
          transactionEm,
          inviterUserId,
          ['customer_accounts.invite', 'customer_accounts.roles.manage'],
          scope,
        )
      },
      (tenantId) => requireCustomerPortalEnabled(container, tenantId),
    )
  } catch (error) {
    if (isCustomerInvitationEmailConflictError(error)) {
      const { translate } = await resolveTranslations()
      return NextResponse.json({
        ok: false,
        error: translate('customer_accounts.errors.emailAlreadyExists', 'An account with this email address already exists'),
      }, { status: 409 })
    }
    throw error
  }
  if (!result) {
    return NextResponse.json({ ok: false, error: 'Invalid or expired invitation' }, { status: 400 })
  }

  const { user, invitation } = result
  return runWithDatabaseExecutionContext({ kind: 'tenant', tenantId: user.tenantId, source: 'public-token', operation: 'customer-invitation-accepted' }, async () => {
    const tenantContainer = await createRequestContainer()
    try {
      const customerSessionService = tenantContainer.resolve('customerSessionService') as CustomerSessionService
      const customerRbacService = tenantContainer.resolve('customerRbacService') as CustomerRbacService
      const resolvedFeatures = await customerRbacService.getEffectiveFeatures(user.id, {
        tenantId: user.tenantId,
        organizationId: user.organizationId,
      })

      const ip = getClientIp(req, 0)
      const userAgent = req.headers.get('user-agent') || null
      const { rawToken, jwt } = await customerSessionService.createSession(user, resolvedFeatures, ip, userAgent)

      await emitCustomerAccountsEvent('customer_accounts.user.created', {
        id: user.id,
        email: user.email,
        tenantId: user.tenantId,
        organizationId: user.organizationId,
        invitationId: invitation.id,
      }).catch(() => undefined)

      await emitCustomerAccountsEvent('customer_accounts.invitation.accepted', {
        invitationId: invitation.id,
        userId: user.id,
        tenantId: user.tenantId,
      }).catch(() => undefined)

      const res = NextResponse.json({
        ok: true,
        user: {
          id: user.id,
          email: user.email,
          displayName: user.displayName,
          emailVerified: true,
        },
        resolvedFeatures,
      }, { status: 201 })

      res.cookies.set('customer_auth_token', jwt, {
        httpOnly: true,
        path: '/',
        sameSite: 'lax',
        secure: process.env.NODE_ENV === 'production',
        maxAge: 60 * 60 * 8,
      })
      res.cookies.set('customer_session_token', rawToken, {
        httpOnly: true,
        path: '/',
        sameSite: 'lax',
        secure: process.env.NODE_ENV === 'production',
        maxAge: 60 * 60 * 24 * 30,
      })

      return res
    } finally {
      await tenantContainer.dispose()
    }
  })
}

const acceptSuccessSchema = z.object({
  ok: z.literal(true),
  user: z.object({
    id: z.string().uuid(),
    email: z.string().email(),
    displayName: z.string(),
    emailVerified: z.boolean(),
  }),
  resolvedFeatures: z.array(z.string()),
})

const errorSchema = z.object({ ok: z.literal(false), error: z.string() })

const methodDoc: OpenApiMethodDoc = {
  summary: 'Accept customer invitation',
  description: 'Accepts an invitation, creates the user account, assigns roles, and auto-logs in.',
  tags: ['Customer Authentication'],
  requestBody: {
    schema: invitationAcceptSchema,
    description: 'Invitation acceptance with token, password, and display name.',
  },
  responses: [
    { status: 201, description: 'Invitation accepted and user created', schema: acceptSuccessSchema },
  ],
  errors: [
    { status: 400, description: 'Invalid or expired invitation', schema: errorSchema },
    { status: 403, description: 'Customer portal is disabled or request was submitted cross-site', schema: errorSchema },
    { status: 409, description: 'An account with this email address already exists', schema: errorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Accept customer invitation',
  description: 'Handles invitation acceptance for customer accounts.',
  methods: { POST: methodDoc },
}
