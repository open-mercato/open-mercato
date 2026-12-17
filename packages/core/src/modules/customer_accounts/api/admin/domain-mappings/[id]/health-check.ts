import { toRouteErrorResponse } from '@open-mercato/shared/lib/crud/route-error-response'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
<<<<<<< HEAD
import {
  validateCrudMutationGuard,
  runCrudMutationGuardAfterSuccess,
} from '@open-mercato/shared/lib/crud/mutation-guard'
import { DomainMappingService } from '@open-mercato/core/modules/customer_accounts/services/domainMappingService'
=======
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { DomainMappingService } from '@open-mercato/core/modules/customer_accounts/services/domainMappingService'

import { hasDomainMappingErrorCode } from '../../../../lib/domainMappingLifecycle'
>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))

const FEATURE = 'customer_accounts.domain.manage'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: [FEATURE] },
}

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

  const container = await createRequestContainer()
  const rbac = container.resolve('rbacService') as RbacService

  const { id } = await ctx.params
  const service = container.resolve('domainMappingService') as DomainMappingService
  const record = await service.findById(id, { tenantId: auth.tenantId })
  if (!record) return NextResponse.json({ ok: false, error: 'Not found' }, { status: 404 })
  const allowed = await rbac.userHasAllFeatures(auth.sub, [FEATURE], {
    tenantId: auth.tenantId,
    organizationId: record.organizationId,
  })
  if (!allowed) return NextResponse.json({ ok: false, error: 'Forbidden' }, { status: 403 })

  const guardResult = await validateCrudMutationGuard(container, {
    tenantId: auth.tenantId,
    organizationId: record.organizationId,
    userId: auth.sub,
    resourceKind: 'customer_accounts.domain_mapping',
    resourceId: id,
    operation: 'update',
    requestMethod: req.method,
    requestHeaders: req.headers,
  })
  if (guardResult && !guardResult.ok) {
    return NextResponse.json(guardResult.body, { status: guardResult.status })
  }

  let updated
  try {
    updated = await service.healthCheck(id)
  } catch (err) {
    if (isCrudHttpError(err) && err.status === 409 && err.body.code === 'domain_mapping_not_verified') {
      const { translate } = await resolveTranslations()
      return NextResponse.json({
        ok: false,
        error: translate('customer_accounts.domainMapping.dns.txtUnverified'),
        code: 'domain_mapping_not_verified',
      }, { status: 409 })
    }
    if (hasDomainMappingErrorCode(err, 'domain_mapping_unavailable')) {
      return NextResponse.json({ ok: false, error: 'Not found' }, { status: 404 })
    }
    return toRouteErrorResponse(err, {
      request: req,
      module: 'customer_accounts',
      code: 'customer_accounts.domain_health_check_failed',
      body: (message) => ({ ok: false, error: message }),
    })
  }

  if (guardResult?.ok && guardResult.shouldRunAfterSuccess) {
    await runCrudMutationGuardAfterSuccess(container, {
      tenantId: auth.tenantId,
      organizationId: record.organizationId,
      userId: auth.sub,
      resourceKind: 'customer_accounts.domain_mapping',
      resourceId: id,
      operation: 'update',
      requestMethod: req.method,
      requestHeaders: req.headers,
      metadata: guardResult.metadata ?? null,
    })
  }

  return NextResponse.json({
    ok: true,
    domainMapping: {
      id: updated.id,
      hostname: updated.hostname,
      status: updated.status,
      tlsRetryCount: updated.tlsRetryCount,
      tlsFailureReason: updated.tlsFailureReason ?? null,
    },
  })
}

const errorSchema = z.object({ ok: z.literal(false), error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'CustomerAccounts',
  summary: 'TLS health check for a custom domain mapping',
  methods: {
    POST: {
      summary: 'Trigger TLS health check',
      description:
        'Runs an HTTPS probe to verify Traefik has provisioned a certificate. On success: transitions the mapping to active.',
      responses: [
        {
          status: 200,
          description: 'OK',
          schema: z.object({
            ok: z.literal(true),
            domainMapping: z.object({
              id: z.string().uuid(),
              hostname: z.string(),
              status: z.string(),
              tlsRetryCount: z.number().int().nonnegative(),
              tlsFailureReason: z.string().nullable(),
            }),
          }),
        },
      ],
      errors: [
        { status: 409, description: 'DNS ownership must be verified before checking TLS health', schema: errorSchema.extend({ code: z.literal('domain_mapping_not_verified') }) },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'Not found', schema: errorSchema },
      ],
    },
  },
}
