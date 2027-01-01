import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { pricingCatalogQuerySchema } from '../../../data/validators'
import { modelIdCandidates } from '../../../lib/pricing/modelIds'
import { availableKeySet, listEffectiveCatalog, listProviderModels, loadModelUsage, unpricedProviderModels, type CatalogItem } from '../../../lib/pricing/catalogService'
import { isTrackedItem, loadTrackedModelSets, trackedModelIds, type TrackedModelSets } from '../../../lib/pricing/watchedModels'
import { resolveAgentRegistry } from '../../../lib/sdk/agentRegistry'
import { resolveRequestOrganizationId } from '../../../lib/requestOrganization'
import { BUILTIN_PRICE_SNAPSHOT } from '../../../lib/pricing/builtinSnapshot'
import { hasPricingOverrideWriteAccess } from '../../../commands/pricing'
import { agentOrchestratorTag } from '../../openapi'

/**
 * The tenant's effective model price catalog: one row per provider/model with
 * the version in force (tenant override > env > LiteLLM > models.dev > built-in),
 * whether a connected provider serves it, and how the tenant's agents used it
 * over the last 30 days. Also returns the provider model listings it joined.
 */

type HandlerContext = { auth?: AuthContext | null }
export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['agent_orchestrator.agents.view'] },
}

export async function GET(req: Request, ctx: HandlerContext = {}) {
  const auth = ctx.auth ?? null
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const url = new URL(req.url)
  const parsed = pricingCatalogQuerySchema.safeParse(Object.fromEntries(url.searchParams))
  if (!parsed.success) return NextResponse.json({ error: 'Invalid query', details: parsed.error.issues }, { status: 400 })
  const container = await createRequestContainer()
  const em = (container.resolve('em') as EntityManager).fork()
  const query = parsed.data
  const tenantId = auth.tenantId ?? null
  let organizationId: string | null = null
  if (tenantId) {
    try {
      organizationId = await resolveRequestOrganizationId({ req, auth, container })
    } catch (err) {
      if (isCrudHttpError(err)) {
        return crudHttpErrorResponse(err)
      }
      throw err
    }
  }
  const providers = await listProviderModels({ refresh: query.refresh })
  const availableKeys = availableKeySet(providers)
  const tracked: TrackedModelSets | null =
    tenantId && organizationId
      ? await loadTrackedModelSets(em, { tenantId, organizationId }, resolveAgentRegistry(container))
      : null
  const usage = await loadModelUsage(em, tenantId && organizationId ? { tenantId, organizationId } : null)
  const scope = query.scope ?? (query.onlyAvailable ? 'available' : query.onlyUsed ? 'used' : 'all')
  const trackedOnly = scope === 'tracked' && !query.model
  const models = query.model
    ? modelIdCandidates(query.model)
    : trackedOnly
      ? trackedModelIds(tracked ?? { watchedKeys: new Set(), agentKeys: new Set(), agentModels: new Set(), overrideKeys: new Set() }, usage.keys())
      : undefined
  const catalog =
    models && models.length === 0
      ? []
      : await listEffectiveCatalog(em, tenantId, { models, usage }, availableKeys, organizationId)
  const isTracked = (item: CatalogItem) => (tracked ? isTrackedItem(item, tracked) : item.usage != null || item.source === 'override')
  const needle = query.q?.trim().toLowerCase() ?? ''
  const matching = (needle ? catalog.filter((item) => item.key.toLowerCase().includes(needle)) : catalog).filter(
    (item) => !trackedOnly || isTracked(item),
  )
  const providerOptions = [...new Set(matching.map((item) => item.provider))].sort((left, right) => left.localeCompare(right))
  const byProvider = query.provider ? matching.filter((item) => item.provider === query.provider) : matching
  const scoped = byProvider.filter(
    (item) =>
      (scope !== 'available' || item.available) &&
      (scope !== 'used' || item.usage != null) &&
      (scope !== 'tracked' || isTracked(item)),
  )
  const page = query.page ?? 1
  const pageItems = query.pageSize ? scoped.slice((page - 1) * query.pageSize, page * query.pageSize) : scoped
  const items = pageItems.map((item) => ({ ...item, watched: tracked?.watchedKeys.has(item.key) ?? false }))
  let unpricedModels: Array<{ provider: string; model: string }> = []
  if (!query.model) {
    const providerModelIds = providers.flatMap((listing) => listing.models.flatMap((model) => modelIdCandidates(model)))
    const priced = trackedOnly
      ? providerModelIds.length > 0
        ? await listEffectiveCatalog(em, tenantId, { models: providerModelIds, usage }, availableKeys, organizationId)
        : []
      : catalog
    unpricedModels = unpricedProviderModels(providers, priced)
  }
  return NextResponse.json({
    items,
    total: scoped.length,
    page,
    pageSize: query.pageSize ?? scoped.length,
    counts: {
      tracked: byProvider.filter(isTracked).length,
      all: trackedOnly ? null : byProvider.length,
      available: trackedOnly ? null : byProvider.filter((item) => item.available).length,
      used: byProvider.filter((item) => item.usage != null).length,
    },
    providerOptions,
    providers: providers.map((entry) => ({ provider: entry.provider, modelCount: entry.models.length, error: entry.error, fetchedAt: entry.fetchedAt })),
    unpricedModels,
    builtinSnapshotDate: BUILTIN_PRICE_SNAPSHOT.snapshotDate,
    canWriteOverrides: await hasPricingOverrideWriteAccess(container, auth, tenantId),
  })
}

const rate = z.string().nullable()
const catalogItemSchema = z.object({
  key: z.string(),
  provider: z.string(),
  model: z.string(),
  source: z.string(),
  pricingVersionId: z.string(),
  effectiveFrom: z.string(),
  currency: z.string(),
  inputPer1M: rate,
  cachedInputPer1M: rate,
  cacheWritePer1M: rate,
  outputPer1M: rate,
  contextWindow: z.number().nullable(),
  hasContextTiers: z.boolean(),
  hasServiceTiers: z.boolean(),
  available: z.boolean(),
  usage: z.object({ runs: z.number(), agents: z.number(), costMicros: z.number() }).nullable(),
  watched: z.boolean(),
})

export const openApi: OpenApiRouteDoc = {
  tag: agentOrchestratorTag,
  summary: 'Model price catalog',
  methods: {
    GET: {
      summary: 'List the effective model prices for the tenant',
      description:
        'Paged with `page`/`pageSize` (all rows when `pageSize` is omitted); `scope`, `provider` and `q` filter. `scope=tracked` returns only the models the organization cares about (watched, used in 30 days, overridden, or set as an agent default) without loading the whole catalog, so `counts.all` and `counts.available` are null there, while `counts` and `providerOptions` describe the search before scope and provider filters. `model` narrows to one model id (and its dated aliases) without loading the whole catalog. One row per provider/model with the price version in force (tenant override, deployment env, LiteLLM, models.dev, or the built-in snapshot), standard-tier rates per 1M tokens, whether a connected provider serves the model, and 30-day usage by the tenant’s agents. canWriteOverrides tells whether the caller may add or retire tenant price overrides (agent_orchestrator.pricing.manage in every organization of the tenant). Provider model lists come from each configured provider’s /models endpoint (keys never leave the server). Gated by agent_orchestrator.agents.view.',
      query: pricingCatalogQuerySchema,
      responses: [
        {
          status: 200,
          description: 'Catalog',
          schema: z.object({
            items: z.array(catalogItemSchema),
            total: z.number(),
            page: z.number(),
            pageSize: z.number(),
            counts: z.object({ tracked: z.number(), all: z.number().nullable(), available: z.number().nullable(), used: z.number() }),
            providerOptions: z.array(z.string()),
            providers: z.array(z.object({ provider: z.string(), modelCount: z.number(), error: z.string().nullable(), fetchedAt: z.string() })),
            unpricedModels: z.array(z.object({ provider: z.string(), model: z.string() })),
            builtinSnapshotDate: z.string(),
            canWriteOverrides: z.boolean(),
          }),
        },
      ],
      errors: [{ status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) }],
    },
  },
}
