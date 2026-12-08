import { NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { SsoConfigService } from '../../../services/ssoConfigService'
import { ssoDomainReleaseSchema } from '../../../data/validators'
import { resolveSsoAdminContext } from '../../admin-context'
import { handleSsoAdminApiError, ssoErrorResponse } from '../../error-handler'

export const metadata = {
  POST: {
    requireAuth: true,
    requireFeatures: ['sso.config.manage'],
    rateLimit: { points: 10, duration: 60, keyPrefix: 'sso_domain_release' },
  },
}

export async function POST(req: Request) {
  try {
    const { auth, scope } = await resolveSsoAdminContext(req)
    const parsed = ssoDomainReleaseSchema.safeParse(await req.json().catch(() => null))
    if (!parsed.success) {
      return ssoErrorResponse('sso.errors.invalidRequest', 'Invalid request', 400, { details: parsed.error.flatten() })
    }
    const container = await createRequestContainer()
    const rbacService = container.resolve<RbacService>('rbacService')
    const acl = await rbacService.loadAcl(auth!.sub, {
      tenantId: auth?.tenantId ?? null,
      organizationId: auth?.orgId ?? null,
    })
    const service = container.resolve<SsoConfigService>('ssoConfigService')
    const result = await service.releaseDomainClaim(
      { ...scope, isSuperAdmin: acl.isSuperAdmin === true },
      parsed.data.domain,
      parsed.data.reason,
    )
    return NextResponse.json(result)
  } catch (err) {
    return handleSsoAdminApiError(err, 'SSO Domain Release API')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'SSO',
  summary: 'Release a verified SSO domain claim',
  methods: {
    POST: {
      summary: 'Platform operator release of a disputed verified domain claim',
      description: 'Super-admin only. Releases the current verified claim for the domain so its owner can complete a fresh DNS verification. The release, actor and reason are logged and emitted as `sso.domain.released`.',
      tags: ['SSO'],
      requestBody: { contentType: 'application/json', schema: ssoDomainReleaseSchema },
      responses: [{ status: 200, description: 'Claim released' }],
      errors: [
        { status: 403, description: 'Caller is not a platform operator' },
        { status: 404, description: 'No verified claim for the domain' },
      ],
    },
  },
}
