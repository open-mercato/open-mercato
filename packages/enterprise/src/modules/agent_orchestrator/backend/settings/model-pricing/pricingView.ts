import type { PriceRule, PriceSchedule } from '../../../lib/pricing/types'

export type CatalogItemView = {
  key: string
  provider: string
  model: string
  source: PriceSchedule['source']
  pricingVersionId: string
  effectiveFrom: string
  currency: string
  inputPer1M: string | null
  cachedInputPer1M: string | null
  cacheWritePer1M: string | null
  outputPer1M: string | null
  contextWindow: number | null
  hasContextTiers: boolean
  hasServiceTiers: boolean
  available: boolean
  usage: { runs: number; agents: number; costMicros: number } | null
  watched?: boolean
}

export type ProviderStatusView = { provider: string; modelCount: number; error: string | null; fetchedAt: string }

export type CatalogResponse = {
  items?: CatalogItemView[]
  canWriteOverrides?: boolean
  total?: number
  page?: number
  pageSize?: number
  counts?: { tracked: number; all: number | null; available: number | null; used: number }
  providerOptions?: string[]
  providers?: ProviderStatusView[]
  unpricedModels?: Array<{ provider: string; model: string }>
  builtinSnapshotDate?: string
}

export type PriceVersionView = PriceSchedule & {
  notes: string | null
  retiredAt: string | null
  tenantScoped: boolean
  updatedAt?: string | null
}

export const SOURCE_TAG_VARIANT: Record<string, 'brand' | 'info' | 'neutral' | 'success' | 'warning'> = {
  override: 'brand',
  env: 'warning',
  litellm: 'info',
  models_dev: 'info',
  builtin: 'neutral',
}

export function formatRate(value: string | null | undefined, locale?: string): string {
  if (value == null) return '—'
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return value
  return new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 4 }).format(numeric)
}

export function formatTokens(value: number | null | undefined, locale?: string): string {
  if (value == null) return '—'
  return new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(value)
}

export function ruleConditionKeys(rule: PriceRule, locale?: string): Array<{ key: string; values?: Record<string, string> }> {
  const parts: Array<{ key: string; values?: Record<string, string> }> = []
  if (rule.when?.minPromptTokens) parts.push({ key: 'agent_orchestrator.pricing.condition.above', values: { tokens: new Intl.NumberFormat(locale).format(rule.when.minPromptTokens) } })
  if (rule.when?.serviceTier && rule.when.serviceTier !== 'standard') parts.push({ key: `agent_orchestrator.pricing.tier.${rule.when.serviceTier}` })
  if (rule.when?.region) parts.push({ key: 'agent_orchestrator.pricing.condition.region', values: { region: rule.when.region } })
  return parts
}
