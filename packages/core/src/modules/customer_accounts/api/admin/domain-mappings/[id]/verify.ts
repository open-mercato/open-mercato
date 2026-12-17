import { toRouteErrorResponse } from '@open-mercato/shared/lib/crud/route-error-response'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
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

  let result
  try {
    result = await service.verify(id)
  } catch (err) {
    if (hasDomainMappingErrorCode(err, 'domain_mapping_unavailable')) {
      return NextResponse.json({ ok: false, error: 'Not found' }, { status: 404 })
    }
    return toRouteErrorResponse(err, {
      request: req,
      module: 'customer_accounts',
      code: 'customer_accounts.domain_verify_failed',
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
      id: result.domainMapping.id,
      hostname: result.domainMapping.hostname,
      status: result.domainMapping.status,
      verifiedAt: result.domainMapping.verifiedAt?.toISOString() ?? null,
      lastDnsCheckAt: result.domainMapping.lastDnsCheckAt?.toISOString() ?? null,
      dnsFailureReason: result.domainMapping.dnsFailureReason ?? null,
    },
    diagnostics: result.diagnostics ?? null,
  })
}

const errorSchema = z.object({ ok: z.literal(false), error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'CustomerAccounts',
  summary: 'Verify a custom domain mapping (DNS check)',
  methods: {
    POST: {
      summary: 'Trigger DNS verification',
      description:
        'Checks the mapping-specific TXT record and the CNAME, A, or reverse-resolve routing configuration. Returns diagnostics on failure.',
      responses: [
        {
          status: 200,
          description: 'OK — see status',
          schema: z.object({
            ok: z.literal(true),
            domainMapping: z.object({
              id: z.string().uuid(),
              hostname: z.string(),
              status: z.string(),
              verifiedAt: z.string().nullable(),
              lastDnsCheckAt: z.string().nullable(),
              dnsFailureReason: z.string().nullable(),
            }),
            diagnostics: z.unknown().nullable(),
          }),
        },
      ],
      errors: [
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'Not found', schema: errorSchema },
      ],
    },
  },
}
