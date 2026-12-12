import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { getModules } from '@open-mercato/shared/lib/i18n/server'
import { createRequestContainer, type AppContainer } from '@open-mercato/shared/lib/di/container'
import { synthesizeRestrictedEntityFeatures } from '@open-mercato/core/modules/entities/lib/restrictedEntityFeatures'
import { resolveAclFeatureCatalogProviders, type AclFeatureCatalogItem } from '@open-mercato/shared/lib/auth/featureCatalog'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportError } from '@open-mercato/telemetry'

const logger = createLogger('auth.api').child({ component: 'feature-catalog' })

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['auth.acl.manage'] },
}

type FeatureItem = {
  id: string
  title: string
  module: string
  dependsOn?: string[]
}

function normalizeDependsOn(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const trimmed = entry.trim()
    if (!trimmed) continue
    out.push(trimmed)
  }
  if (out.length === 0) return undefined
  return Array.from(new Set(out))
}

function toFeatureItem(item: AclFeatureCatalogItem): FeatureItem | null {
  if (!item || typeof item.id !== 'string' || !item.id.trim()) return null
  if (typeof item.module !== 'string' || !item.module.trim()) return null
  const id = item.id.trim()
  const base: FeatureItem = {
    id,
    title: typeof item.title === 'string' && item.title.trim() ? item.title : id,
    module: item.module.trim(),
  }
  const deps = normalizeDependsOn(item.dependsOn)
  if (deps) base.dependsOn = deps
  return base
}

async function listProviderFeatures(container: AppContainer, tenantId: string | null): Promise<FeatureItem[]> {
  const items: FeatureItem[] = []
  for (const provider of resolveAclFeatureCatalogProviders(container)) {
    try {
      const listed = await provider.listFeatures({ tenantId, container })
      for (const entry of Array.isArray(listed) ? listed : []) {
        const item = toFeatureItem(entry)
        if (item) items.push(item)
      }
    } catch (error) {
      reportError(error, { logger, module: 'auth', code: 'auth.feature_catalog_provider_failed' })
    }
  }
  return items
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const modules = getModules()
  const items: FeatureItem[] = (modules || []).flatMap((m: any) =>
    (m.features || []).map((f: any) => {
      const deps = normalizeDependsOn(f?.dependsOn)
      const base: FeatureItem = {
        id: String(f.id),
        title: String(f.title || f.id),
        module: String(f.module || m.id),
      }
      if (deps) base.dependsOn = deps
      return base
    })
  )
  // Append synthesized per-entity features for the tenant's restricted custom
  // entities so they can be granted in the ACL editor. Tenant-scoped; never
  // throws (falls back to the static catalog on any failure).
  let container: AppContainer | null = null
  try {
    container = await createRequestContainer()
    const em = container.resolve('em') as any
    const synthesized = await synthesizeRestrictedEntityFeatures(em, auth.tenantId ?? null)
    for (const item of synthesized) {
      const deps = normalizeDependsOn(item.dependsOn)
      const base: FeatureItem = { id: item.id, title: item.title, module: item.module }
      if (deps) base.dependsOn = deps
      items.push(base)
    }
  } catch {}
  if (container) items.push(...await listProviderFeatures(container, auth.tenantId ?? null))

  // Deduplicate by id (keep first occurrence)
  const byId = new Map<string, FeatureItem>()
  for (const it of items) if (!byId.has(it.id)) byId.set(it.id, it)
  const list = Array.from(byId.values()).sort((a, b) => a.module.localeCompare(b.module) || a.id.localeCompare(b.id))

  // Build module info map
  const moduleInfo = new Map<string, { id: string; title: string }>()
  for (const m of modules) {
    if (m.id) {
      moduleInfo.set(m.id, { id: m.id, title: m.info?.title || m.info?.name || m.id })
    }
  }

  return NextResponse.json({ items: list, modules: Array.from(moduleInfo.values()) })
}

const featureItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  module: z.string(),
  dependsOn: z.array(z.string()).optional(),
})

const featureModuleSchema = z.object({
  id: z.string(),
  title: z.string(),
})

const featuresResponseSchema = z.object({
  items: z.array(featureItemSchema),
  modules: z.array(featureModuleSchema),
})

const featuresMethodDoc: OpenApiMethodDoc = {
  summary: 'List declared feature flags',
  description: 'Returns all static features contributed by the enabled modules, plus tenant-scoped features from registered ACL feature catalog providers, along with their module source.',
  tags: ['Authentication & Accounts'],
  responses: [
    {
      status: 200,
      description: 'Aggregated feature catalog',
      schema: featuresResponseSchema,
    },
  ],
  errors: [
    {
      status: 401,
      description: 'Missing authentication',
      schema: z.object({ error: z.string() }),
    },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'List declared feature flags',
  methods: {
    GET: featuresMethodDoc,
  },
}
