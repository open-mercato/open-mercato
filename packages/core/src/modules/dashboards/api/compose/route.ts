import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveDashboardOrganization } from '../../lib/layoutScope'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { generateObject } from 'ai'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveDashboardAiModel } from '../../lib/dashboardAiModel'
import { checkDashboardAiRateLimit } from '../../lib/dashboardAiRateLimit'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { loadAllWidgets } from '@open-mercato/core/modules/dashboards/lib/widgets'
import { resolveAllowedWidgetIds } from '@open-mercato/core/modules/dashboards/lib/access'
import { dashboardsErrorSchema, dashboardsTag } from '../openapi'
import { buildAnalyticsCatalogResponse } from '../analytics/catalog/route'
import { sanitizeAiConfig } from '../analytics/custom-metric/ai/route'
import {
  CUSTOM_METRIC_WIDGET_ID,
  SECTION_HEADER_WIDGET_ID,
  buildComposerSystemPrompt,
  composeHeuristically,
  composedViewSchema,
  toComposerWidget,
  validateComposition,
  type ComposeRepairNote,
  type SettingsSanitizer,
  isComposableWidgetId,
} from '../../lib/compose'
import { dashboardsErrorResponse, reportDashboardsError } from '../../lib/apiErrors'

const logger = createLogger('dashboards').child({ component: 'compose-api' })

const AI_TIMEOUT_MS = 20_000

/** Widgets that only host a home mode or a saved canvas; the composer never places them. */
const HOST_ONLY_WIDGETS: ReadonlySet<string> = new Set(['dashboards.generated'])

type AiModel = Parameters<typeof generateObject>[0]['model']

export const composeRequestSchema = z.object({
  goal: z.string().trim().min(3).max(600),
})

const composedLayoutItemSchema = z.object({
  id: z.string(),
  widgetId: z.string(),
  order: z.number(),
  priority: z.number().optional(),
  size: z.enum(['sm', 'md', 'lg', 'full']).optional(),
  settings: z.unknown().optional(),
})

const repairNoteSchema = z.object({
  kind: z.enum(['unknown_widget', 'not_allowed', 'duplicate', 'alternative_conflict', 'kpi_limit', 'item_limit', 'invalid_settings', 'orphan_section_header']),
  widgetId: z.string().optional(),
  keptWidgetId: z.string().optional(),
})

const composeResponseSchema = z.object({
  view: z
    .object({
      name: z.string(),
      summary: z.string(),
      items: z.array(z.object({ layout: composedLayoutItemSchema, rationale: z.string().nullable() })),
    })
    .nullable(),
  repairs: z.array(repairNoteSchema),
  /** `model` when an AI provider composed the view, `heuristic` when the deterministic fallback did. */
  source: z.enum(['model', 'heuristic']),
  aiAvailable: z.boolean(),
})

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['dashboards.configure'] },
}

async function withTimeout<T>(operation: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(() => reject(new Error(message)), timeoutMs)
  })
  try {
    return await Promise.race([operation, timeout])
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle)
  }
}

const sectionHeaderSettingsSchema = z.object({ title: z.string().trim().min(1).max(120), description: z.string().max(240).optional() })

function buildSettingsSanitizer(analyticsCatalog: Awaited<ReturnType<typeof buildAnalyticsCatalogResponse>>): SettingsSanitizer {
  return (widgetId, settings) => {
    if (widgetId === CUSTOM_METRIC_WIDGET_ID) {
      const config = sanitizeAiConfig(settings, analyticsCatalog)
      return config ? { ok: true, settings: config } : { ok: false }
    }
    if (widgetId === SECTION_HEADER_WIDGET_ID) {
      const parsed = sectionHeaderSettingsSchema.safeParse(settings)
      return parsed.success ? { ok: true, settings: parsed.data } : { ok: false }
    }
    return { ok: true, settings: null }
  }
}

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return await dashboardsErrorResponse('api.errors.unauthorized', 'Unauthorized', 401)
  const tenantId = auth.tenantId ?? null
  if (!tenantId) return await dashboardsErrorResponse('dashboards.errors.tenant_required', 'Tenant context is required', 400)

  const body = await readJsonSafe(req, null)
  const parsed = composeRequestSchema.safeParse(body)
  if (!parsed.success) {
    return await dashboardsErrorResponse('api.errors.invalidPayload', 'Invalid request payload', 400, { issues: parsed.error.issues })
  }

  const container = await createRequestContainer()
  // Keep the widget catalog lookup isolated from the composition session.
  const em = (container.resolve('em') as EntityManager).fork({ clear: true, freshEventManager: true, useContext: true })
  const rbac = container.resolve('rbacService') as RbacService
  const userId = String(auth.sub)
  const organizationId = await resolveDashboardOrganization(req, container, auth)
  if (organizationId instanceof Response) return organizationId
  const rbacScope = { tenantId, organizationId }

  if (!(await rbac.userHasAllFeatures(userId, ['dashboards.configure'], rbacScope))) {
    return await dashboardsErrorResponse('api.errors.forbidden', 'Forbidden', 403)
  }

  const effectiveFeatures = await rbac.getEffectiveFeatures(userId, rbacScope)
  const widgets = await loadAllWidgets()
  if (widgets.length === 0) {
    return await dashboardsErrorResponse('api.errors.serviceUnavailable', 'Widget registry unavailable', 503)
  }
  const allowedIds = new Set(await resolveAllowedWidgetIds(
    em,
    { userId, tenantId, organizationId, features: effectiveFeatures, isSuperAdmin: false },
    widgets,
  ))
  const { locale, translate } = await resolveTranslations()
  const composerWidgets = widgets
    .filter((widget) => allowedIds.has(widget.metadata.id) && !HOST_ONLY_WIDGETS.has(widget.metadata.id) && isComposableWidgetId(widget.metadata.id))
    .map((widget) => toComposerWidget(widget.metadata, translate))

  const analyticsCatalog = await buildAnalyticsCatalogResponse(
    container.resolve('analyticsRegistry'),
    (features) => (features.length === 0 ? Promise.resolve(true) : rbac.userHasAllFeatures(userId, features, rbacScope)),
    translate,
  )
  const sanitizeSettings = buildSettingsSanitizer(analyticsCatalog)

  const model: AiModel | null = resolveDashboardAiModel(container)
  let proposal = null as z.infer<typeof composedViewSchema> | null
  let source: 'model' | 'heuristic' = 'heuristic'
  if (model) {
    const limited = await checkDashboardAiRateLimit(container, 'prompt', { userId, tenantId })
    if (limited) return limited
    try {
      const result = await withTimeout(
        generateObject({
          model,
          schema: composedViewSchema,
          system: buildComposerSystemPrompt(composerWidgets, analyticsCatalog, locale),
          prompt: parsed.data.goal,
          temperature: 0.2,
        }),
        AI_TIMEOUT_MS,
        `[internal] dashboard composition timed out after ${AI_TIMEOUT_MS}ms`,
      )
      proposal = result.object
      source = 'model'
    } catch (err) {
      logger.error('Dashboard composition failed; falling back to heuristic composer', { err })
      reportDashboardsError(err, 'compose.model_failed')
    }
  }
  if (!proposal) {
    proposal = composeHeuristically(parsed.data.goal, composerWidgets)
  }

  const { view, notes } = validateComposition(proposal, { widgets: composerWidgets, allowedWidgetIds: allowedIds, sanitizeSettings })
  const repairs: ComposeRepairNote[] = notes
  return NextResponse.json({
    view: view.items.length > 0 ? { name: view.name, summary: view.summary, items: view.items } : null,
    repairs,
    source,
    aiAvailable: model !== null,
  })
}

const composePostDoc: OpenApiMethodDoc = {
  summary: 'Compose a dashboard view from a stated goal',
  description:
    'Assembles a draft dashboard view from the widgets the caller may place, guided by each widget\'s intent metadata and validated against composition rules before it is returned. Nothing is persisted: the client opens the result as a draft the user saves or discards. Falls back to a deterministic composer when no AI provider is configured.',
  tags: [dashboardsTag],
  requestBody: { contentType: 'application/json', schema: composeRequestSchema },
  responses: [{ status: 200, description: 'Composed draft view with validation notes.', schema: composeResponseSchema }],
  errors: [
    { status: 400, description: 'Invalid payload', schema: dashboardsErrorSchema },
    { status: 401, description: 'Authentication required', schema: dashboardsErrorSchema },
    { status: 403, description: 'Missing dashboards.configure feature', schema: dashboardsErrorSchema },
    { status: 429, description: 'Too many AI requests from this user', schema: dashboardsErrorSchema },
    { status: 503, description: 'Widget registry unavailable', schema: dashboardsErrorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: dashboardsTag,
  summary: 'Dashboard view composer',
  methods: { POST: composePostDoc },
}
