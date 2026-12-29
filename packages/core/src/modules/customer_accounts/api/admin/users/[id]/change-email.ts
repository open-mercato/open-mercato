import { resolveOptionalActionLogService } from '@open-mercato/shared/lib/commands/optional-action-log-service'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { sendEmail } from '@open-mercato/shared/lib/email/send'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { getSecurityEmailBaseUrl } from '@open-mercato/shared/lib/url'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { findAdminScopedCustomerUser } from '@open-mercato/core/modules/customer_accounts/lib/adminOrganizationScope'
import { adminChangeEmailSchema } from '@open-mercato/core/modules/customer_accounts/data/validators'
import {
  CustomerUserService,
  isCustomerEmailChangeError,
  type CustomerEmailChangeError,
} from '@open-mercato/core/modules/customer_accounts/services/customerUserService'
import { CustomerSessionService } from '@open-mercato/core/modules/customer_accounts/services/customerSessionService'
import { CustomerTokenService } from '@open-mercato/core/modules/customer_accounts/services/customerTokenService'
import { emitCustomerAccountsEvent } from '@open-mercato/core/modules/customer_accounts/events'
import {
  resolveCustomerPortalRoot,
  urlForCustomerOrg,
} from '@open-mercato/core/modules/customer_accounts/lib/customerUrl'
import { findOrganizationInTenant } from '@open-mercato/core/modules/customer_accounts/lib/organizationLookup'
import CustomerSignupVerificationEmail from '@open-mercato/core/modules/customer_accounts/emails/CustomerSignupVerificationEmail'
import CustomerEmailChangedNoticeEmail from '@open-mercato/core/modules/customer_accounts/emails/CustomerEmailChangedNoticeEmail'

export const metadata = {}

const logger = createLogger('customer_accounts').child({ component: 'admin-change-email' })
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const USER_RESOURCE_KIND = 'customer_accounts.user'

async function resolveVerifyUrl(
  req: Request,
  organizationId: string,
  tenantId: string,
  token: string,
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  em: EntityManager,
): Promise<string> {
  const encodedToken = encodeURIComponent(token)
  const verifyQuery = `token=${encodedToken}&mode=email-change`
  try {
    const portalRoot = await resolveCustomerPortalRoot(organizationId, { container, allowRelative: true })
    if (portalRoot) {
      if (portalRoot.startsWith('http://') || portalRoot.startsWith('https://')) {
        return `${portalRoot}/verify?${verifyQuery}`
      }
      try {
        const baseUrl = getSecurityEmailBaseUrl(req)
        return `${baseUrl}${portalRoot}/verify?${verifyQuery}`
      } catch {
        // Fall through to urlForCustomerOrg
      }
    }
  } catch {
    // Fall through to urlForCustomerOrg
  }
  try {
    return await urlForCustomerOrg(organizationId, `/verify?${verifyQuery}`, { container })
  } catch {
    const baseUrl = getSecurityEmailBaseUrl(req)
    const org = await findOrganizationInTenant(em, organizationId, tenantId)
    const route = org?.slug ? `${baseUrl}/${org.slug}/portal/verify` : `${baseUrl}/portal/verify`
    return `${route}?${verifyQuery}`
  }
}

function mapEmailChangeError(
  error: CustomerEmailChangeError,
  translate: (key: string, fallback?: string) => string,
): NextResponse {
  if (error.reason === 'not_found') {
    return NextResponse.json({ ok: false, error: 'User not found' }, { status: 404 })
  }
  if (error.reason === 'user_anonymized') {
    return NextResponse.json(
      {
        ok: false,
        code: error.code,
        error: translate(
          'customer_accounts.admin.detail.changeEmail.error.userAnonymized',
          'Cannot change email for an anonymized user',
        ),
      },
      { status: 409 },
    )
  }
  if (error.reason === 'email_taken') {
    return NextResponse.json(
      {
        ok: false,
        code: error.code,
        error: translate(
          'customer_accounts.admin.detail.changeEmail.error.emailTaken',
          'Another account in this tenant already uses this email address',
        ),
      },
      { status: 409 },
    )
  }
  return NextResponse.json(
    {
      ok: false,
      code: error.code,
      error: translate(
        'customer_accounts.admin.detail.changeEmail.error.unchanged',
        'New email address must be different from the current email address',
      ),
    },
    { status: 400 },
  )
}

export async function POST(req: Request, { params }: { params: { id: string } }) {
  if (!UUID_RE.test(params.id)) {
    return NextResponse.json({ ok: false, error: 'Invalid user ID' }, { status: 400 })
  }

  const auth = await getAuthFromRequest(req)
  if (!auth) {
    return NextResponse.json({ ok: false, error: 'Authentication required' }, { status: 401 })
  }

  const container = await createRequestContainer()
  const organizationScope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  if (Array.isArray(organizationScope.allowedIds) && organizationScope.allowedIds.length === 0) {
    return NextResponse.json({ ok: false, error: 'Insufficient permissions' }, { status: 403 })
  }
  if (organizationScope.selectionRejected) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      {
        ok: false,
        error: translate(
          'directory.errors.organizationSelectionInvalid',
          'Your selected organization is no longer available. Please re-select an organization and try again.',
        ),
        code: 'organization_selection_invalid',
      },
      { status: 422 },
    )
  }
  if (isExplicitlyEmptyOrganizationScope(organizationScope)) {
    return NextResponse.json({ ok: false, error: 'Insufficient permissions' }, { status: 403 })
  }
  const effectiveTenantId = organizationScope.tenantId ?? auth.tenantId ?? null
  if (!effectiveTenantId) {
    return NextResponse.json({ ok: false, error: 'Insufficient permissions' }, { status: 403 })
  }
  const rbacOrganizationId = organizationScope.selectedId
    ?? (Array.isArray(organizationScope.filterIds) && organizationScope.filterIds.length === 1
      ? organizationScope.filterIds[0]
      : null)
  const rbacService = container.resolve('rbacService') as RbacService
  const hasAccess = await rbacService.userHasAllFeatures(auth.sub, ['customer_accounts.manage'], {
    tenantId: effectiveTenantId,
    organizationId: rbacOrganizationId,
  })
  if (!hasAccess) {
    return NextResponse.json({ ok: false, error: 'Insufficient permissions' }, { status: 403 })
  }

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ ok: false, error: 'Invalid request body' }, { status: 400 })
  }

  const parsed = adminChangeEmailSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { ok: false, error: 'Validation failed', details: parsed.error.flatten().fieldErrors },
      { status: 400 },
    )
  }

  const em = container.resolve('em') as EntityManager
  const { translate } = await resolveTranslations()

  const lookup = await findAdminScopedCustomerUser({
    container,
    auth,
    request: req,
    em,
    userId: params.id,
    requiredFeatures: ['customer_accounts.manage'],
    mutation: true,
    includeDeleted: true,
  })
  if (!lookup.ok) return lookup.response
  const existing = lookup.user
  if (existing.organizationId !== rbacOrganizationId) {
    const hasTargetAccess = await rbacService.userHasAllFeatures(auth.sub, ['customer_accounts.manage'], {
      tenantId: existing.tenantId,
      organizationId: existing.organizationId,
    })
    if (!hasTargetAccess) {
      return NextResponse.json({ ok: false, error: 'Insufficient permissions' }, { status: 403 })
    }
  }
  const scope = { tenantId: existing.tenantId, organizationId: existing.organizationId }
  if (existing.anonymizedAt) {
    return NextResponse.json(
      {
        ok: false,
        code: 'customer_accounts.user_anonymized',
        error: translate(
          'customer_accounts.admin.detail.changeEmail.error.userAnonymized',
          'Cannot change email for an anonymized user',
        ),
      },
      { status: 409 },
    )
  }
  if (existing.deletedAt) {
    return NextResponse.json({ ok: false, error: 'User not found' }, { status: 404 })
  }

  try {
    await enforceCommandOptimisticLockWithGuards(container, {
      resourceKind: USER_RESOURCE_KIND,
      resourceId: existing.id,
      current: existing.updatedAt ?? existing.createdAt ?? null,
      request: req,
    })
  } catch (err) {
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
    throw err
  }

  const guardResult = await runRouteMutationGuards({
    container,
    req,
    auth: { tenantId: scope.tenantId, organizationId: scope.organizationId, userId: auth.sub },
    input: {
      resourceKind: USER_RESOURCE_KIND,
      resourceId: existing.id,
      operation: 'update',
      mutationPayload: { id: existing.id },
    },
  })
  if (!guardResult.ok) {
    return guardResult.response
  }

  const customerUserService = container.resolve('customerUserService') as CustomerUserService
  const customerSessionService = container.resolve('customerSessionService') as CustomerSessionService
  const customerTokenService = container.resolve('customerTokenService') as CustomerTokenService

  let result: Awaited<ReturnType<CustomerUserService['changeEmail']>>
  try {
    result = await customerUserService.changeEmail(params.id, scope, parsed.data.email, {
      customerSessionService,
      customerTokenService,
    })
  } catch (err) {
    if (isCustomerEmailChangeError(err)) {
      return mapEmailChangeError(err, translate)
    }
    throw err
  }

  await guardResult.runAfterSuccess()

  const actionLogService = resolveOptionalActionLogService(container)
  if (actionLogService) {
    try {
      await actionLogService.log({
        tenantId: result.user.tenantId,
        organizationId: result.user.organizationId,
        actorUserId: auth.sub,
        commandId: 'customer_accounts.user.change_email',
        actionLabel: translate('customer_accounts.actions.changeEmail', 'Change portal sign-in email'),
        resourceKind: 'customer_accounts:customer_user',
        resourceId: result.user.id,
        context: {
          sessionsRevoked: true,
          emailVerificationRequired: true,
        },
      })
    } catch (err) {
      logger.error('Failed to record email-change audit log', { userId: result.user.id, err })
      getTelemetryRuntime()?.reportError(err, {
        module: 'customer_accounts',
        code: 'customer_accounts.email_changed_audit_failed',
        attributes: { userId: result.user.id },
      })
    }
  }

  try {
    await emitCustomerAccountsEvent('customer_accounts.user.email_changed', {
      id: result.user.id,
      tenantId: result.user.tenantId,
      organizationId: result.user.organizationId,
    })
  } catch (err) {
    logger.error('Failed to emit email-changed event', { userId: result.user.id, err })
    getTelemetryRuntime()?.reportError(err, {
      module: 'customer_accounts',
      code: 'customer_accounts.email_changed_event_failed',
      attributes: { userId: result.user.id },
    })
  }

  try {
    const verifyUrl = await resolveVerifyUrl(
      req,
      result.user.organizationId,
      result.user.tenantId,
      result.verificationToken,
      container,
      em,
    )
    await sendEmail({
      to: result.newEmail,
      subject: translate('customer_accounts.changeEmail.verify.subject', 'Verify your new portal email address'),
      react: CustomerSignupVerificationEmail({
        verifyUrl,
        copy: {
          preview: translate(
            'customer_accounts.changeEmail.verify.preview',
            'Confirm your new email address to restore portal sign-in.',
          ),
          title: translate(
            'customer_accounts.changeEmail.verify.title',
            'Verify your new email address',
          ),
          body: translate(
            'customer_accounts.changeEmail.verify.body',
            'An administrator updated the sign-in email for your portal account. Confirm this email address before signing in again.',
          ),
          cta: translate(
            'customer_accounts.changeEmail.verify.cta',
            'Verify email address',
          ),
          hint: translate(
            'customer_accounts.changeEmail.verify.hint',
            'This verification link expires in 24 hours. If you did not expect this change, please contact support.',
          ),
        },
      }),
      tenantId: result.user.tenantId,
      organizationId: result.user.organizationId,
    })
  } catch (err) {
    logger.error('Failed to send email-change verification email', { userId: result.user.id, err })
    getTelemetryRuntime()?.reportError(err, {
      module: 'customer_accounts',
      code: 'customer_accounts.email_changed_verification_send_failed',
      attributes: { userId: result.user.id },
    })
  }

  if (result.previousEmail && result.previousEmail.includes('@')) {
    try {
      await sendEmail({
        to: result.previousEmail,
        subject: translate('customer_accounts.changeEmail.notice.subject', 'Your portal sign-in email was changed'),
        react: CustomerEmailChangedNoticeEmail({
          copy: {
            preview: translate(
              'customer_accounts.changeEmail.notice.preview',
              'An administrator changed the sign-in email on your portal account.',
            ),
            title: translate(
              'customer_accounts.changeEmail.notice.title',
              'Sign-in email changed',
            ),
            body: translate(
              'customer_accounts.changeEmail.notice.body',
              'An administrator changed the sign-in email address for your portal account. All active portal sessions have been signed out.',
            ),
            hint: translate(
              'customer_accounts.changeEmail.notice.hint',
              'If you did not request or expect this change, please contact your account administrator immediately.',
            ),
          },
        }),
        tenantId: result.user.tenantId,
        organizationId: result.user.organizationId,
      })
    } catch (err) {
      logger.error('Failed to send email-change notice email', { userId: result.user.id, err })
      getTelemetryRuntime()?.reportError(err, {
        module: 'customer_accounts',
        code: 'customer_accounts.email_changed_notice_send_failed',
        attributes: { userId: result.user.id },
      })
    }
  }

  return NextResponse.json({
    ok: true,
    email: result.newEmail,
    emailVerifiedAt: null,
    updatedAt: result.updatedAt.toISOString(),
  })
}

const successSchema = z.object({
  ok: z.literal(true),
  email: z.string().email(),
  emailVerifiedAt: z.null(),
  updatedAt: z.string().datetime(),
})

const errorSchema = z.object({
  ok: z.literal(false),
  error: z.string(),
  code: z.string().optional(),
})

const methodDoc: OpenApiMethodDoc = {
  summary: 'Change customer user sign-in email (admin)',
  description:
    'Updates a portal user sign-in email in place while preserving the account and its relationships. Clears email verification, revokes all active sessions, deletes unused verification/magic-link/password-reset tokens, sends a verification link to the new address, and sends a no-link notice to the previous address.',
  tags: ['Customer Accounts Admin'],
  requestBody: { schema: adminChangeEmailSchema },
  responses: [{ status: 200, description: 'Sign-in email changed; verification required before sign-in', schema: successSchema }],
  errors: [
    { status: 400, description: 'Validation failed or email address unchanged', schema: errorSchema },
    { status: 401, description: 'Not authenticated', schema: errorSchema },
    { status: 403, description: 'Insufficient permissions', schema: errorSchema },
    { status: 404, description: 'User not found in tenant/organization scope', schema: errorSchema },
    { status: 409, description: 'Email already taken in tenant, user is anonymized, or optimistic-lock conflict', schema: errorSchema },
    { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Change customer user sign-in email (admin)',
  pathParams: z.object({ id: z.string().uuid() }),
  methods: { POST: methodDoc },
}
