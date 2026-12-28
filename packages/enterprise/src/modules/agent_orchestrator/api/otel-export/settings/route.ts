import { NextResponse } from 'next/server'
import type { AwilixContainer } from 'awilix'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveRequestOrganizationId } from '../../../lib/requestOrganization'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { OTEL_EXPORT_CONTENT_MODES, OTEL_EXPORT_DESTINATIONS, otelExportSettingsSchema } from '../../../data/validators'
import {
  readOtelExportSettings,
  resolveOtelExportDeployment,
} from '../../../lib/trace/otel/exportSettings'
import {
  EMPTY_OTEL_EXPORT_HEALTH,
  readOtelExportHealth,
  type OtelExportHealth,
} from '../../../lib/trace/otel/exportHealth'
import {
  readOtelExportIntegrationStatus,
  type OtelExportIntegrationStatus,
} from '../../../lib/trace/otel/exportDestination'
import {
  OTEL_EXPORT_CONTENT_WRITE_FEATURES,
  OTEL_EXPORT_WRITE_FEATURES,
  UPDATE_OTEL_EXPORT_SETTINGS_COMMAND_ID,
  hasOtelExportTenantWideFeatures,
  resolveOtelExportContentError,
  resolveOtelExportDestinationSettingError,
  type UpdateOtelExportSettingsCommandInput,
  type UpdateOtelExportSettingsCommandResult,
} from '../../../commands/otelExport'
import { agentOrchestratorTag } from '../../openapi'

/**
 * Read/write the tenant's OTel export settings.
 *
 * Reading uses the trace view gate and returns only a redacted view of the
 * deployment configuration: whether an endpoint and a trace link template are
 * configured, never the endpoint URL, the headers or the template itself.
 * The caller organization's export integration is reduced to whether it is
 * configured and enabled.
 * `canWrite` tells the page whether to offer the form and `canWriteContent`
 * whether it may offer content export. Writing needs
 * `agents.manage` (plus `trace.view_content` to ask for content export) in every
 * organization of the tenant, because the export carries every organization's
 * traces; an admin limited to some organizations gets 403. It goes through an undoable command whose `updatedAt` is the
 * optimistic-lock version of the tenant's config row.
 */

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['agent_orchestrator.trace.view'] },
  PUT: { requireAuth: true, requireFeatures: [...OTEL_EXPORT_WRITE_FEATURES] },
}

function deploymentView() {
  const deployment = resolveOtelExportDeployment()
  return {
    enabled: deployment.enabled,
    switchOn: deployment.switchOn,
    endpointConfigured: deployment.endpoint !== null,
    protocol: deployment.protocol,
    protocolSupported: deployment.protocolSupported,
    contentAllowed: deployment.contentAllowed,
    tenantEndpointsAllowed: deployment.tenantEndpointsAllowed,
    traceLinkConfigured: deployment.traceUrlTemplate !== null,
  }
}

async function readHealth(
  container: AwilixContainer,
  tenantId: string | null,
  organizationId: string | null,
): Promise<OtelExportHealth> {
  if (!tenantId || !organizationId) return { ...EMPTY_OTEL_EXPORT_HEALTH }
  return readOtelExportHealth(container, { tenantId, organizationId })
}

async function readIntegration(
  container: AwilixContainer,
  tenantId: string | null,
  organizationId: string | null,
): Promise<OtelExportIntegrationStatus> {
  if (!tenantId) return { configured: false, enabled: false }
  return readOtelExportIntegrationStatus(container, { tenantId, organizationId })
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const container = await createRequestContainer()
  const organizationId = await resolveRequestOrganizationId({ req, auth, container })
  const tenantId = auth.tenantId ?? null
  const { settings, source, updatedAt } = await readOtelExportSettings(container, tenantId)
  const health = await readHealth(container, tenantId, organizationId)
  const integration = await readIntegration(container, tenantId, organizationId)
  const canWrite = await hasOtelExportTenantWideFeatures(container, auth, tenantId, OTEL_EXPORT_WRITE_FEATURES)
  const canWriteContent =
    canWrite && (await hasOtelExportTenantWideFeatures(container, auth, tenantId, OTEL_EXPORT_CONTENT_WRITE_FEATURES))
  return NextResponse.json({
    settings,
    source,
    updatedAt,
    deployment: deploymentView(),
    health,
    integration,
    canWrite,
    canWriteContent,
  })
}

export async function PUT(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!auth.tenantId) {
    return NextResponse.json(
      { error: 'A tenant scope is required to save the OTel export settings' },
      { status: 400 },
    )
  }

  const container = await createRequestContainer()
  const organizationId = await resolveRequestOrganizationId({ req, auth, container })
  if (!(await hasOtelExportTenantWideFeatures(container, auth, auth.tenantId, OTEL_EXPORT_WRITE_FEATURES))) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const parsed = otelExportSettingsSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid OTel export settings', details: parsed.error.issues },
      { status: 400 },
    )
  }

  if (parsed.data.content === 'full') {
    if (!(await hasOtelExportTenantWideFeatures(container, auth, auth.tenantId, OTEL_EXPORT_CONTENT_WRITE_FEATURES))) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }
    const contentError = resolveOtelExportContentError(parsed.data, resolveOtelExportDeployment())
    if (contentError) return NextResponse.json({ error: contentError }, { status: 422 })
  }

  const destinationError = resolveOtelExportDestinationSettingError(parsed.data, resolveOtelExportDeployment())
  if (destinationError) return NextResponse.json({ error: destinationError }, { status: 422 })

  const commandBus = container.resolve('commandBus') as CommandBus
  const commandCtx: CommandRuntimeContext = {
    container,
    auth: { ...auth, orgId: organizationId },
    organizationScope: null,
    selectedOrganizationId: organizationId,
    organizationIds: organizationId ? [organizationId] : null,
    request: req,
  }

  try {
    const { result } = await commandBus.execute<
      UpdateOtelExportSettingsCommandInput,
      UpdateOtelExportSettingsCommandResult
    >(UPDATE_OTEL_EXPORT_SETTINGS_COMMAND_ID, {
      input: { tenantId: auth.tenantId, settings: parsed.data },
      ctx: commandCtx,
    })
    const health = await readHealth(container, auth.tenantId, organizationId)
    const integration = await readIntegration(container, auth.tenantId, organizationId)
    return NextResponse.json({ ...result, deployment: deploymentView(), health, integration })
  } catch (err) {
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    throw err
  }
}

const errorSchema = z.object({ error: z.string() })

const settingsResponseSchema = z.object({
  settings: z.object({
    enabled: z.boolean(),
    content: z.enum(OTEL_EXPORT_CONTENT_MODES),
    exportUserIds: z.boolean(),
    agentAllowlist: z.array(z.string()).optional(),
    destination: z.enum(OTEL_EXPORT_DESTINATIONS),
  }),
  source: z.enum(['tenant', 'instance', 'default']),
  updatedAt: z.string().nullable(),
  deployment: z.object({
    enabled: z.boolean(),
    switchOn: z.boolean(),
    endpointConfigured: z.boolean(),
    protocol: z.string(),
    protocolSupported: z.boolean(),
    contentAllowed: z.boolean(),
    tenantEndpointsAllowed: z.boolean(),
    traceLinkConfigured: z.boolean(),
  }),
  health: z.object({
    lastSuccessAt: z.string().nullable(),
    lastErrorAt: z.string().nullable(),
    lastErrorCode: z.string().nullable(),
  }),
  integration: z.object({
    configured: z.boolean(),
    enabled: z.boolean(),
  }),
  canWrite: z.boolean().optional(),
  canWriteContent: z.boolean().optional(),
})

const conflictSchema = z.object({
  error: z.string(),
  code: z.string(),
  currentUpdatedAt: z.string(),
  expectedUpdatedAt: z.string(),
})

export const openApi: OpenApiRouteDoc = {
  tag: agentOrchestratorTag,
  summary: 'Agent OTel export settings',
  methods: {
    GET: {
      summary: 'Read the tenant OTel export settings',
      description:
        'Returns the tenant’s OTel export settings (or the disabled default), the row version for optimistic locking, a redacted view of the deployment configuration, whether the caller organization’s agent_orchestrator_otel_export integration is configured and enabled, and the last export success/error. The endpoint URLs, headers and trace link template are never returned. Gated by agent_orchestrator.trace.view.',
      responses: [{ status: 200, description: 'Resolved settings', schema: settingsResponseSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing agent_orchestrator.trace.view', schema: errorSchema },
      ],
    },
    PUT: {
      summary: 'Save the tenant OTel export settings',
      description:
        'Writes the tenant-scoped settings through the undoable agent_orchestrator.otelExportSettings.update command. Send the x-om-ext-optimistic-lock-expected-updated-at header with the updatedAt from GET to reject a stale save with 409. Requires agent_orchestrator.agents.manage in every organization of the tenant (or super admin); content "full" also requires agent_orchestrator.trace.view_content tenant-wide and is refused with 422 content_export_not_allowed while the deployment denies content export (OM_AGENT_OTEL_EXPORT_CONTENT is not allow); destination "integration" is refused with 422 tenant_endpoints_not_allowed while the deployment denies tenant endpoints (OM_AGENT_OTEL_EXPORT_TENANT_ENDPOINTS is not allow).',
      responses: [{ status: 200, description: 'Saved settings', schema: settingsResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid settings or missing tenant', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        {
          status: 403,
          description: 'Missing agent_orchestrator.agents.manage (or agent_orchestrator.trace.view_content for content export) in some organization of the tenant',
          schema: errorSchema,
        },
        { status: 409, description: 'The settings changed since they were read', schema: conflictSchema },
        {
          status: 422,
          description: 'Content export or tenant endpoints are not allowed by the deployment',
          schema: errorSchema,
        },
        { status: 503, description: 'Config store unavailable', schema: errorSchema },
      ],
    },
  },
}
