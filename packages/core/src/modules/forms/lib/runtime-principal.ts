/**
 * Public runtime principal guard — phase 2d.
 *
 * Resolves the acting principal for a public-runtime submission request from
 * EITHER a submission access token (`Authorization: Bearer <token>`) OR a
 * portal customer session, in that order.
 *
 * Critical invariant (R-2d-4): when the principal comes from an access token,
 * the org/tenant are NEVER trusted from the token body — they are re-derived
 * from the persisted `forms_form_submission` row. The token only authorizes a
 * single `(submissionId, invitationId, role)` triple; it asserts the token's
 * submission matches the route's submission before trusting anything. The
 * token is also only honoured while its invitation is live (not revoked or
 * expired) and its actor row on the submission is active; the role comes from
 * that actor row, never from the token.
 */

import type { EntityManager } from '@mikro-orm/postgresql'
import { getCustomerAuthFromRequest } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
import { FormInvitation, FormSubmission, FormSubmissionActor } from '../data/entities'
import { INVITATION_ACCESS_CLOSED_STATUSES } from '../services/distribution-service'
import { verifyAccessToken } from '../services/distribution-token'

export type RuntimePrincipal = {
  source: 'token' | 'customer'
  principal: string
  role: string | null
  organizationId: string
  tenantId: string
  submissionId: string
  invitationExpiresAt?: Date
}

export type ResolveRuntimePrincipalArgs = {
  req: Request
  submissionId: string
  em: EntityManager
}

function readBearerToken(req: Request): string | null {
  const header = req.headers.get('authorization') ?? req.headers.get('Authorization')
  if (!header) return null
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (!match) return null
  const token = match[1].trim()
  return token.length > 0 ? token : null
}

export async function resolveRuntimePrincipal(
  args: ResolveRuntimePrincipalArgs,
): Promise<RuntimePrincipal | null> {
  const { req, submissionId, em } = args

  const bearer = readBearerToken(req)
  if (bearer) {
    const verified = verifyAccessToken(bearer)
    if (verified.ok && verified.submissionId === submissionId && verified.invitationId) {
      const submission = await em.findOne(FormSubmission, {
        id: submissionId,
        deletedAt: null,
      })
      if (!submission || submission.erasedAt) return null
      const invitation = await em.findOne(FormInvitation, {
        id: verified.invitationId,
        organizationId: submission.organizationId,
        tenantId: submission.tenantId,
        deletedAt: null,
      })
      if (
        !invitation ||
        invitation.submissionId !== submissionId ||
        INVITATION_ACCESS_CLOSED_STATUSES.has(invitation.status) ||
        (invitation.expiresAt != null && invitation.expiresAt.getTime() <= Date.now())
      ) {
        return null
      }
      const actor = await em.findOne(FormSubmissionActor, {
        submissionId,
        organizationId: submission.organizationId,
        userId: invitation.id,
        revokedAt: null,
        deletedAt: null,
      })
      if (!actor) return null
      return {
        source: 'token',
        principal: verified.invitationId,
        role: actor.role,
        organizationId: submission.organizationId,
        tenantId: submission.tenantId,
        submissionId,
        ...(invitation.expiresAt ? { invitationExpiresAt: invitation.expiresAt } : {}),
      }
    }
    // A present-but-invalid bearer token does not fall through to customer
    // auth — it is an explicit (failed) authorization attempt.
    return null
  }

  const auth = await getCustomerAuthFromRequest(req)
  if (auth) {
    // A portal session authenticates the customer; it does not by itself
    // authorize them on THIS submission. Authorization is the active actor row,
    // exactly as `SubmissionService.save()` requires — and the actor's role is
    // what the read-slice is computed from. Without this lookup the branch
    // returned `role: null`, which `getCurrent` used to read as "do not slice",
    // so any portal customer could read any submission in their own
    // organization fully decrypted and unsliced.
    const actor = await em.findOne(FormSubmissionActor, {
      submissionId,
      organizationId: auth.orgId,
      userId: auth.sub,
      revokedAt: null,
      deletedAt: null,
    })
    if (!actor) return null
    return {
      source: 'customer',
      principal: auth.sub,
      role: actor.role,
      organizationId: auth.orgId,
      tenantId: auth.tenantId,
      submissionId,
    }
  }

  return null
}
