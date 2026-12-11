import type { ApiInterceptor } from '@open-mercato/shared/lib/crud/api-interceptor'
import { verifyJwt } from '@open-mercato/shared/lib/auth/jwt'
import { resolveMfaEnrollmentRedirect } from '../lib/enforcement-redirect'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { StaffSessionIdentity } from '../../../lib/staffSessionToken'
import { resolveLoginMfaAdmission } from '../lib/login-mfa-admission'

function readStaffLoginIdentity(token: string): StaffSessionIdentity | null {
  const payload = verifyJwt(token)
  if (typeof payload?.sub !== 'string' || !payload.sub) return null

  const stringClaim = (claim: unknown) => typeof claim === 'string' ? claim : null
  return {
    subject: payload.sub,
    sessionId: stringClaim(payload.sid),
    tenantId: stringClaim(payload.tenantId),
    organizationId: stringClaim(payload.orgId),
    email: stringClaim(payload.email),
    roles: Array.isArray(payload.roles) ? payload.roles.filter((value: unknown): value is string => typeof value === 'string') : [],
  }
}

export const interceptors: ApiInterceptor[] = [
  {
    id: 'security.auth.login.mfa-challenge',
    targetRoute: 'auth/login',
    methods: ['POST'],
    priority: 50,
    async after(_request, response, context) {
      if (response.statusCode !== 200) return {}
      if (response.body.ok !== true || response.body.mfa_required === true) return {}
      if (typeof response.body.token !== 'string' || response.body.token.length === 0) return {}

      const identity = readStaffLoginIdentity(response.body.token)
      if (!identity) return {}

      const admission = await resolveLoginMfaAdmission(
        context.container as { resolve: (name: string) => unknown },
        identity,
        { source: 'auth/login' },
      )
      if (admission.status !== 'challenge') return {}
      return {
        replace: {
          ok: true,
          mfa_required: true,
          challenge_id: admission.challengeId,
          available_methods: admission.availableMethods,
          token: admission.pendingToken,
        },
      }
    },
  },
  {
    id: 'security.mfa.enrollment.api',
    targetRoute: '*',
    scope: 'request',
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    priority: 100,
    async before(_request, context) {
      const auth = context.auth
      if (!auth || auth.isApiKey || auth.mfa_pending) return { ok: true }
      const routePattern = context.routePattern?.replace(/^\/+|\/+$/g, '').replace(/^api\//, '') ?? ''
      if (
        routePattern === 'auth/login'
        || routePattern === 'auth/logout'
        || routePattern === 'auth/profile'
        || routePattern === 'auth/session/refresh'
        || routePattern === 'security/profile'
        || routePattern === 'security/profile/password'
        || routePattern === 'security/mfa'
        || routePattern.startsWith('security/mfa/')
      ) return { ok: true }

      const enrollmentRedirect = await resolveMfaEnrollmentRedirect({
        auth,
        pathname: `/api/${routePattern}`,
        container: context.container,
        failClosed: true,
      })
      if (!enrollmentRedirect) return { ok: true }
      const { t } = await resolveTranslations()
      return { ok: false, statusCode: 403, message: t('security.profile.mfa.enforcement.notice.text') }
    },
  },
]
