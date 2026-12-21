import { DataExitError } from '../../lib/tableJsonExporter'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  apiError,
  listTenantOrganizations,
  listTenants,
  resolveDataExitScopeAccess,
  resolveDataExitRequest,
} from '../../lib/apiContext'
import { resolveTargetTenantId } from '../../lib/access'
import { dataExitErrorSchema } from '../../lib/apiSchemas'
import { resolveDataExitConfig } from '../../lib/config'
import { isTwoPersonErasureApprovalRequired } from '../../lib/erasureApprovalPolicy'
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
  const [
    organizations,
    view,
    organizationExport,
    tenantExport,
    plain,
    download,
    subjectExport,
    subjectAnonymize,
    subjectDelete,
    subjectErasureApprove,
    requireTwoPersonErasureApproval,
    tenants,
  ] = await Promise.all([
    listTenantOrganizations(ctx, tenantId),
    resolveDataExitScopeAccess(ctx, tenantId, ['data_exit.view']),
    resolveDataExitScopeAccess(ctx, tenantId, ['data_exit.view', 'data_exit.export_organization']),
    resolveDataExitScopeAccess(ctx, tenantId, ['data_exit.view', 'data_exit.export_tenant']),
    resolveDataExitScopeAccess(ctx, tenantId, ['data_exit.export_plain']),
    resolveDataExitScopeAccess(ctx, tenantId, ['data_exit.view', 'data_exit.download']),
    resolveDataExitScopeAccess(ctx, tenantId, ['data_exit.subject_export']),
    resolveDataExitScopeAccess(ctx, tenantId, ['data_exit.subject_anonymize']),
    resolveDataExitScopeAccess(ctx, tenantId, ['data_exit.subject_delete']),
    resolveDataExitScopeAccess(ctx, tenantId, ['data_exit.subject_erasure_approve']),
    isTwoPersonErasureApprovalRequired(ctx.container, tenantId).catch((error: unknown) => {
      if (error instanceof DataExitError && error.code === 'erasure_policy_unavailable') return true
      throw error
    }),
    ctx.access.isSuperAdmin ? listTenants(ctx.em) : [],
  ])
  const visible = organizations.filter(({ id, archived }) => !archived && view.visibleOrganizationIds.has(id))
  const exportable = visible.filter(({ id }) => organizationExport.visibleOrganizationIds.has(id))
  const config = resolveDataExitConfig()
  return NextResponse.json({
    tenantId,
    currentUserId: ctx.auth.isApiKey ? null : ctx.auth.sub,
    isSuperAdmin: ctx.access.isSuperAdmin,
    tenants,
    organizations: visible.map(({ id, name }) => ({ id, name })),
    capabilities: {
      exportOrganization: exportable.length > 0,
      exportTenant: tenantExport.tenantWide,
      exportPlain: (tenantExport.tenantWide && plain.tenantWide) || exportable.some(({ id }) => plain.visibleOrganizationIds.has(id)),
      download: download.tenantWide || download.visibleOrganizationIds.size > 0,
      subjectExport: subjectExport.tenantWide || subjectExport.visibleOrganizationIds.size > 0,
      subjectExportTenantWide: subjectExport.tenantWide,
      subjectAnonymize: subjectAnonymize.tenantWide || subjectAnonymize.visibleOrganizationIds.size > 0,
      subjectAnonymizeTenantWide: subjectAnonymize.tenantWide,
      subjectDelete: subjectDelete.tenantWide || subjectDelete.visibleOrganizationIds.size > 0,
      subjectDeleteTenantWide: subjectDelete.tenantWide,
      subjectErasureApprove: subjectErasureApprove.tenantWide || subjectErasureApprove.visibleOrganizationIds.size > 0,
    },
    requireTwoPersonErasureApproval,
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
  currentUserId: z.string().nullable().optional(),
  isSuperAdmin: z.boolean(),
  tenants: z.array(namedRefSchema),
  organizations: z.array(namedRefSchema),
  capabilities: z.object({
    exportOrganization: z.boolean(),
    exportTenant: z.boolean(),
    exportPlain: z.boolean(),
    download: z.boolean(),
    subjectExport: z.boolean(),
    subjectExportTenantWide: z.boolean(),
    subjectAnonymize: z.boolean().optional(),
    subjectAnonymizeTenantWide: z.boolean().optional(),
    subjectDelete: z.boolean().optional(),
    subjectDeleteTenantWide: z.boolean().optional(),
    subjectErasureApprove: z.boolean().optional(),
  }),
  requireTwoPersonErasureApproval: z.boolean().optional(),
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
