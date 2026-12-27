'use client'

import * as React from 'react'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { modelIdCandidates } from '../../lib/pricing/modelIds'

export const AI_ASSISTANT_AGENT_SETTINGS_HREF = '/backend/config/ai-assistant/agents'
export const MODEL_PRICING_HREF = '/backend/settings/model-pricing'

export type EffectiveModelPrice = {
  currency: string
  inputPer1M: string | null
  cachedInputPer1M: string | null
  outputPer1M: string | null
  source: string
}

export type EffectiveModel = {
  providerId: string | null
  modelId: string | null
  source: string | null
  price: EffectiveModelPrice | null
}

type AgentResolution = { agentId: string; providerId: string | null; modelId: string | null; source: string | null }
type SettingsResponse = { agents?: AgentResolution[] }
type CatalogItem = EffectiveModelPrice & { provider: string; model: string }
type CatalogResponse = { items?: CatalogItem[] }

export function matchCatalogItem<T extends { provider: string; model: string }>(items: readonly T[], providerId: string | null, modelId: string): T | null {
  const candidates = modelIdCandidates(modelId)
  for (const candidate of candidates) {
    const hit = items.find((item) => item.model === candidate && (!providerId || item.provider === providerId))
    if (hit) return hit
  }
  return null
}

async function resolveModel(agent: { id: string; defaultProvider: string | null; defaultModel: string | null }): Promise<EffectiveModel> {
  let providerId = agent.defaultProvider
  let modelId = agent.defaultModel
  let source: string | null = modelId ? 'code' : null
  const settings = await apiCall<SettingsResponse>('/api/ai_assistant/settings').catch(() => null)
  const resolution = settings?.ok ? settings.result?.agents?.find((entry) => entry.agentId === agent.id) ?? null : null
  if (resolution?.modelId) {
    providerId = resolution.providerId ?? providerId
    modelId = resolution.modelId
    source = resolution.source ?? source
  }
  if (!modelId) return { providerId, modelId, source, price: null }
  const search = new URLSearchParams({ model: modelId })
  if (providerId) search.set('provider', providerId)
  const catalog = await apiCall<CatalogResponse>(`/api/agent_orchestrator/pricing/models?${search.toString()}`).catch(() => null)
  const item = catalog?.ok ? matchCatalogItem(catalog.result?.items ?? [], providerId, modelId) : null
  const price = item
    ? { currency: item.currency, inputPer1M: item.inputPer1M, cachedInputPer1M: item.cachedInputPer1M, outputPer1M: item.outputPer1M, source: item.source }
    : null
  return { providerId, modelId, source, price }
}

export function useEffectiveModel(agent: { id: string; defaultProvider: string | null; defaultModel: string | null }): {
  data: EffectiveModel | null
  loading: boolean
} {
  const { id, defaultProvider, defaultModel } = agent
  const scopeVersion = useOrganizationScopeVersion()
  const lastScopeVersionRef = React.useRef(scopeVersion)
  const [state, setState] = React.useState<{ data: EffectiveModel | null; loading: boolean }>({ data: null, loading: true })
  React.useEffect(() => {
    const scopeChanged = lastScopeVersionRef.current !== scopeVersion
    lastScopeVersionRef.current = scopeVersion
    let cancelled = false
    setState((current) => ({ data: scopeChanged ? null : current.data, loading: true }))
    resolveModel({ id, defaultProvider, defaultModel })
      .then((data) => {
        if (!cancelled) setState({ data, loading: false })
      })
      .catch(() => {
        if (!cancelled) setState({ data: null, loading: false })
      })
    return () => {
      cancelled = true
    }
  }, [id, defaultProvider, defaultModel, scopeVersion])
  return state
}

export function formatPricePer1M(value: string | null, currency: string, locale: string): string | null {
  if (value == null) return null
  const amount = Number(value)
  if (!Number.isFinite(amount)) return null
  return new Intl.NumberFormat(locale, { style: 'currency', currency, maximumFractionDigits: amount >= 1 ? 2 : 4 }).format(amount)
}
