import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { streamText } from 'ai'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveDashboardAiModel } from '../../lib/dashboardAiModel'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { loadAllWidgets } from '@open-mercato/core/modules/dashboards/lib/widgets'
import { resolveAllowedWidgetIds } from '@open-mercato/core/modules/dashboards/lib/access'
import { dashboardsErrorSchema, dashboardsTag } from '../openapi'
import { buildAnalyticsCatalogResponse } from '../analytics/catalog/route'
import { toComposerWidget, isComposableWidgetId } from '../../lib/compose'
import { buildHeuristicSpec, specToPatchLines } from '../../lib/generative/heuristic'
import { buildGenerativeSystemPrompt, buildGenerativeUserPrompt, toGenerativeWidgetSummary } from '../../lib/generative/prompt'
import { sanitizeGenerativeSpec } from '../../lib/generative/validate'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { buildStarterSpec, matchStarter } from '../../lib/generative/starters'
import { investigationSchema, investigationEntity, investigationOrder, classifyRevenue, buildInvestigationSpec } from '../../lib/briefInvestigation'
import type { GenerativeSpec } from '../../lib/generative/catalog'
import { dashboardsErrorResponse, reportDashboardsError } from '../../lib/apiErrors'
import {
  buildCrudErrorResponse,
  createScopedFeatureChecker,
  resolveAuthorizedMultiOrgScope,
} from '../../lib/authorizedOrgScope'

const logger = createLogger('dashboards').child({ component: 'generate-api' })

export const GENERATE_SOURCE_HEADER = 'x-om-generate-source'

const MAX_OUTPUT_TOKENS = 6_000

type AiModel = Parameters<typeof streamText>[0]['model']

const specSchema = z.object({
  root: z.string(),
  elements: z.record(z.string(), z.unknown()),
}).passthrough()

export const generateRequestSchema = z.object({
  investigation: investigationSchema.optional(),
  goal: z.string().trim().min(3).max(600),
  /** The canvas as currently shown, so a follow-up sentence edits it instead of starting over. */
  spec: specSchema.nullable().optional(),
})

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['dashboards.configure'] },
}

const EMBED_EXCLUDED: ReadonlySet<string> = new Set(['dashboards.analytics.customMetric', 'dashboards.layout.sectionHeader', 'dashboards.brief', 'dashboards.generated'])

const FIRST_CHUNK_TIMEOUT_MS = 20_000

/**
 * Waits for the model's first chunk before committing to the model path. Provider failures
 * (invalid key, quota, network) surface inside the stream rather than as a thrown error, so a
 * stream that ends or errors before producing text is treated as unavailable and the caller falls
 * back to the deterministic canvas instead of answering with an empty body.
 */
async function openModelStream(textStream: ReadableStream<string>, getError: () => unknown): Promise<ReadableStream<string> | null> {
  const reader = textStream.getReader()
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<null>((resolve) => { timeoutHandle = setTimeout(() => resolve(null), FIRST_CHUNK_TIMEOUT_MS) })
  const first = await Promise.race([reader.read().catch(() => null), timeout]).finally(() => { if (timeoutHandle) clearTimeout(timeoutHandle) })
  if (!first || first.done || getError()) {
    reader.cancel().catch(() => {})
    return null
  }
  return new ReadableStream<string>({
    start(controller) {
      controller.enqueue(first.value)
    },
    async pull(controller) {
      const next = await reader.read()
      if (next.done) controller.close()
      else controller.enqueue(next.value)
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })
}

function textResponse(body: string | ReadableStream<Uint8Array>, source: 'model' | 'heuristic'): Response {
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      [GENERATE_SOURCE_HEADER]: source,
    },
  })
}

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return await dashboardsErrorResponse('api.errors.unauthorized', 'Unauthorized', 401)
  const tenantId = auth.tenantId ?? null
  if (!tenantId) return await dashboardsErrorResponse('dashboards.errors.tenant_required', 'Tenant context is required', 400)

  const body = await readJsonSafe(req, null)
  const parsed = generateRequestSchema.safeParse(body)
  if (!parsed.success) {
    return await dashboardsErrorResponse('api.errors.invalidPayload', 'Invalid request payload', 400, { issues: parsed.error.issues })
  }

  const container = await createRequestContainer()
  // Keep the widget catalog lookup isolated from the generated view session.
  const em = (container.resolve('em') as EntityManager).fork({ clear: true, freshEventManager: true, useContext: true })
  const rbac = container.resolve('rbacService') as RbacService
  const userId = String(auth.sub)
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const { locale, translate } = await resolveTranslations()
  let resolved
  try {
    resolved = resolveAuthorizedMultiOrgScope({
      scope,
      auth,
      request: req,
      translate,
      emptyScopeBehavior: 'forbid',
    })
  } catch (err) {
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
    throw err
  }
  const resolvedTenantId = resolved.tenantId
  const organizationIds = resolved.organizationIds ?? undefined
  const checkScopedFeatures = createScopedFeatureChecker({ rbacService: rbac, userId, resolved })

  let organizationId: string | null = resolved.selectedOrganizationId
  let configureVerified = false
  if (organizationId === null && resolved.organizationIds !== null) {
    if (resolved.organizationIds.length === 1) {
      organizationId = resolved.organizationIds[0]
    } else if (resolved.organizationIds.length > 1) {
      const configureChecks = await Promise.all(
        resolved.organizationIds.map(async (orgId) => (
          (await rbac.userHasAllFeatures(userId, ['dashboards.configure'], { tenantId: resolvedTenantId, organizationId: orgId }))
            ? orgId
            : null
        )),
      )
      organizationId = configureChecks.find((orgId): orgId is string => orgId !== null) ?? null
      if (!organizationId) {
        return await dashboardsErrorResponse('api.errors.forbidden', 'Forbidden', 403)
      }
      configureVerified = true
    }
  }
  const rbacScope = { tenantId: resolvedTenantId, organizationId }

  if (!configureVerified && !(await checkScopedFeatures(['dashboards.configure']))) {
    return await dashboardsErrorResponse('api.errors.forbidden', 'Forbidden', 403)
  }

  const effectiveFeatures = await rbac.getEffectiveFeatures(userId, rbacScope)
  const widgets = await loadAllWidgets()
  if (widgets.length === 0) {
    return await dashboardsErrorResponse('api.errors.serviceUnavailable', 'Widget registry unavailable', 503)
  }
  const allowedIds = new Set(await resolveAllowedWidgetIds(
    em,
    { userId, tenantId: resolvedTenantId, organizationId, features: effectiveFeatures, isSuperAdmin: false },
    widgets,
  ))
  const composerWidgets = widgets
    .filter((widget) => allowedIds.has(widget.metadata.id) && !EMBED_EXCLUDED.has(widget.metadata.id) && isComposableWidgetId(widget.metadata.id))
    .map((widget) => toComposerWidget(widget.metadata, translate))

  const analyticsCatalog = await buildAnalyticsCatalogResponse(
    container.resolve('analyticsRegistry'),
    checkScopedFeatures,
    translate,
  )

  const investigation = parsed.data.investigation
  if (investigation) {
    const readable = new Set(analyticsCatalog.entities.map((entity) => entity.entityType))
    if (organizationIds?.length === 0 || !investigation.facts.every((fact) => readable.has(investigationEntity(fact.key)))
      || !(await checkScopedFeatures(['dashboards.insights.view']))) {
      return await dashboardsErrorResponse('api.errors.forbidden', 'Forbidden', 403)
    }
  }

  const currentSpec = parsed.data.spec
    ? sanitizeGenerativeSpec(parsed.data.spec, { entities: analyticsCatalog.entities, allowedWidgetIds: allowedIds }).spec
    : null

  const model: AiModel | null = resolveDashboardAiModel(container)
  if (model) {
    try {
      let streamError: unknown = null
      const result = streamText({
        model,
        system: buildGenerativeSystemPrompt({
          entities: analyticsCatalog.entities,
          widgets: composerWidgets.map(toGenerativeWidgetSummary),
          locale,
        }),
        prompt: buildGenerativeUserPrompt(investigation
          ? [parsed.data.goal, 'Snapshot displayed to the requester when they opened this finding:', JSON.stringify(investigation),
              'Use the dashboard range for all blocks. Present trends in this priority order unless the user explicitly revises the view:',
              JSON.stringify(investigationOrder(investigation)), investigation.focus === 'revenue' ? 'Computed comparison: ' + classifyRevenue(investigation) : '',
              'A comparison shows association only. Do not speculate about causes or quote fixed figures in saved blocks.'].join('\n')
          : parsed.data.goal, currentSpec),
        temperature: 0.2,
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        abortSignal: req.signal,
        onError: ({ error }) => { streamError = error },
      })
      const stream = await openModelStream(result.textStream, () => streamError)
      if (stream) return textResponse(stream.pipeThrough(new TextEncoderStream()), 'model')
      logger.error('Canvas generation produced no output; falling back to the heuristic canvas', { err: streamError })
      reportDashboardsError(streamError ?? new Error('[internal] Canvas generation produced no output'), 'generate.empty_stream')
    } catch (err) {
      logger.error('Canvas generation failed to start; falling back to the heuristic canvas', { err })
      reportDashboardsError(err, 'generate.model_failed')
    }
  }

  const starter = parsed.data.spec ? null : matchStarter(parsed.data.goal, translate)
  const fallback: GenerativeSpec = investigation
    ? buildInvestigationSpec(investigation, (key) => translate(`dashboards.widgets.aiInsights.metrics.${key === 'new_customers' ? 'newCustomers' : key}`))
    : starter
      ? buildStarterSpec(starter, translate)
      : buildHeuristicSpec(parsed.data.goal, composerWidgets)
  return textResponse(specToPatchLines(fallback), 'heuristic')
}

const generatePostDoc: OpenApiMethodDoc = {
  summary: 'Generate a dashboard canvas from a request',
  description:
    'Streams a json-render spec (one JSON Patch operation per line) that assembles a canvas from design-system blocks bound to the analytics catalog and to the widgets the caller may place. With a configured AI provider the model writes the stream; without one a deterministic canvas is returned in the same format. The response header x-om-generate-source says which. Nothing is persisted; the client validates every block against the catalog before rendering and the user saves the result as a view explicitly.',
  tags: [dashboardsTag],
  requestBody: { contentType: 'application/json', schema: generateRequestSchema },
  responses: [{ status: 200, description: 'JSONL patch stream (text/plain).', schema: z.string() }],
  errors: [
    { status: 400, description: 'Invalid payload', schema: dashboardsErrorSchema },
    { status: 401, description: 'Authentication required', schema: dashboardsErrorSchema },
    { status: 403, description: 'Missing dashboards.configure feature', schema: dashboardsErrorSchema },
    { status: 422, description: 'Selected organization is no longer available', schema: dashboardsErrorSchema },
    { status: 503, description: 'Widget registry unavailable', schema: dashboardsErrorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: dashboardsTag,
  summary: 'Dashboard canvas generator',
  methods: { POST: generatePostDoc },
}
