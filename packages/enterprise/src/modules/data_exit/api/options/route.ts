import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  apiError,
  hasDataExitFeature,
  listTenantOrganizations,
  listTenants,
  resolveDataExitRequest,
  type NamedRef,
} from '../../lib/apiContext'
import { hasAccessToAllOrganizations, resolveTargetTenantId } from '../../lib/access'
import { dataExitErrorSchema } from '../../lib/apiSchemas'
import { resolveDataExitConfig } from '../../lib/config'
import {
  DATA_EXIT_DEFAULT_PART_SIZE_BYTES,
  DATA_EXIT_MAX_PART_SIZE_BYTES,
  DATA_EXIT_MIN_PART_SIZE_BYTES,
} from '../../lib/constants'
import { hasDataExitScheduler } from '../../setup'
import { getModules } from '@open-mercato/shared/lib/modules/registry'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['data_exit.view'] },
}

export async function GET(req: Request) {
  const resolved = await resolveDataExitRequest(req)
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved
  const requestedTenantId = new URL(req.url).searchParams.get('tenantId')
  const tenantId = resolveTargetTenantId(requestedTenantId, ctx.access)
  if (!tenantId) return apiError(requestedTenantId ? 'forbidden' : 'tenant_required', requestedTenantId ? 403 : 400)
  const [exportOrganization, exportTenant, exportPlain, download] = await Promise.all(
    ['data_exit.export_organization', 'data_exit.export_tenant', 'data_exit.export_plain', 'data_exit.download'].map((feature) =>
      hasDataExitFeature(ctx, feature),
    ),
  )
  const organizations = await listTenantOrganizations(ctx.em, tenantId)
  const allowed = ctx.access.allowedOrganizationIds
  const visible: NamedRef[] =
    ctx.access.isSuperAdmin || allowed === null ? organizations : organizations.filter((organization) => allowed.includes(organization.id))
  const tenants = ctx.access.isSuperAdmin ? await listTenants(ctx.em) : []
  const config = resolveDataExitConfig()
  return NextResponse.json({
    tenantId,
    isSuperAdmin: ctx.access.isSuperAdmin,
    tenants,
    organizations: visible,
    capabilities: {
      exportOrganization,
      exportTenant: exportTenant && hasAccessToAllOrganizations(ctx.access, organizations.map((organization) => organization.id)),
      exportPlain,
      download,
    },
    modules: getModules()
      .map((module) => module.id)
      .sort((left, right) => left.localeCompare(right)),
    schedulerAvailable: hasDataExitScheduler(ctx.container),
    retention: { days: config.retentionDays, plainHours: config.plainRetentionHours },
    partSize: {
      defaultBytes: DATA_EXIT_DEFAULT_PART_SIZE_BYTES,
      minBytes: DATA_EXIT_MIN_PART_SIZE_BYTES,
      maxBytes: DATA_EXIT_MAX_PART_SIZE_BYTES,
    },
  })
}

const namedRefSchema = z.object({ id: z.string().uuid(), name: z.string() })

const optionsSchema = z.object({
  tenantId: z.string().uuid(),
  isSuperAdmin: z.boolean(),
  tenants: z.array(namedRefSchema),
  organizations: z.array(namedRefSchema),
  capabilities: z.object({ exportOrganization: z.boolean(), exportTenant: z.boolean(), exportPlain: z.boolean(), download: z.boolean() }),
  modules: z.array(z.string()),
  schedulerAvailable: z.boolean(),
  retention: z.object({ days: z.number(), plainHours: z.number() }),
  partSize: z.object({ defaultBytes: z.number(), minBytes: z.number(), maxBytes: z.number() }),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Data Exit',
  summary: 'Data exit form options',
  methods: {
    GET: {
      summary: 'Get data exit options for the caller',
      description:
        'What the caller may export: scope capabilities, the organizations within their access, tenants (superadmin only), scheduler availability, retention and part-size limits.',
      query: z.object({ tenantId: z.string().uuid().optional() }),
      responses: [{ status: 200, description: 'Options', schema: optionsSchema }],
      errors: [
        { status: 400, description: 'No tenant context', schema: dataExitErrorSchema },
        { status: 401, description: 'Unauthorized', schema: dataExitErrorSchema },
        { status: 403, description: 'Missing data_exit.view or another tenant requested by a non-superadmin', schema: dataExitErrorSchema },
      ],
    },
  },
}
