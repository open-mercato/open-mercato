import { multiplyMoney, restoreMoney, roundMoney, type Money, type MoneySnapshot } from '@open-mercato/shared/lib/money'
import type { AgentFactView } from '../types'
import { resolvePath } from '../proposalFactsData'
import type {
  AgentDefinitionFormState,
  AuthoringCatalogDto,
  CatalogModelItem,
} from './types'

const tokenMemo = new Map<string, number>()

/**
 * Lightweight synchronous client-side token estimator used for real-time editor
 * feedback without firing debounced API requests on every keystroke.
 */
export function estimateTokensClient(text: string): number {
  if (!text) return 0
  const cached = tokenMemo.get(text)
  if (cached !== undefined) return cached
  const parts = text.match(/[\p{L}\p{N}]+|[^\s\p{L}\p{N}]+/gu) ?? []
  let total = 0
  for (const part of parts) {
    total += /[\p{L}\p{N}]/u.test(part) ? Math.ceil(part.length / 4) : 0.75
  }
  const result = Math.round(total)
  if (tokenMemo.size > 400) tokenMemo.clear()
  tokenMemo.set(text, result)
  return result
}

export function formatUsdEstimate(value: Money | MoneySnapshot | null, locale?: string): string {
  if (value === null) return '—'
  const money = 'currency' in value ? value : restoreMoney(value)
  const amount = money.amount
  if (amount.eq(0)) return '$0.00'
  if (amount.lt('0.0001')) return '<$0.0001'
  if (amount.lt(1)) {
    return `$${roundMoney(money, { decimalPlaces: 2 - amount.e, mode: 'halfUp' }).amount.toFixed()}`
  }
  const rounded = roundMoney(money, { decimalPlaces: 2, mode: 'halfUp' })
  const [integer, fraction] = rounded.amount.toFixed(2).split('.')
  const formatted = new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    .formatToParts(BigInt(integer))
    .map((part) => part.type === 'fraction' ? fraction : part.value)
    .join('')
  return `$${formatted}`
}

export function resolveEffectiveModelItem(
  form: Pick<AgentDefinitionFormState, 'defaultProvider' | 'defaultModel'>,
  catalog: AuthoringCatalogDto,
): { providerId: string | null; modelId: string | null; item: CatalogModelItem | null } {
  const providerId = form.defaultProvider ?? catalog.resolvedDefault?.providerId ?? null
  const provider = providerId
    ? catalog.providers.find((p) => p.id === providerId) ?? null
    : null
  const modelId =
    form.defaultModel ??
    (form.defaultProvider ? provider?.defaultModel ?? null : catalog.resolvedDefault?.modelId ?? null)
  const item =
    provider && modelId
      ? provider.models.find((m) => m.id === modelId) ?? null
      : null
  return { providerId, modelId, item }
}

export interface AuthoringTokenBreakdown {
  instructionsTokens: number
  skillsTokens: number
  toolsTokens: number
  outcomeTokens: number
  sampleTokens: number
  totalPromptTokens: number
  expectedSteps: number
  instructionsSharePct: number
  instructionsBilledTokens: number
  instructionsCostPerRunUsd: Money | null
}

export function computeAuthoringTokenBreakdown(
  form: AgentDefinitionFormState,
  catalog: AuthoringCatalogDto,
  inheritedTools: ReadonlySet<string>,
): AuthoringTokenBreakdown {
  const instructionsTokens = estimateTokensClient(form.instructions)
  const skillById = new Map(catalog.skills.map((s) => [s.id, s]))
  const toolById = new Map(catalog.tools.map((t) => [t.id, t]))

  let skillsTokens = 0
  for (const id of form.skills) {
    const skill = skillById.get(id)
    skillsTokens += skill?.estimatedTokens ?? 160
  }

  const allTools = new Set<string>([...form.tools, ...inheritedTools])
  let toolsTokens = 0
  for (const id of allTools) {
    const tool = toolById.get(id)
    toolsTokens += tool?.estimatedTokens ?? 120
  }

  const outcomeTokens = estimateTokensClient(form.outcomeSchemaText)
  const sampleTokens = estimateTokensClient(form.sampleInputText)
  const totalPromptTokens =
    instructionsTokens + skillsTokens + toolsTokens + outcomeTokens + sampleTokens

  const maxStepsNum = Number(form.maxSteps)
  const effectiveMaxSteps =
    Number.isFinite(maxStepsNum) && maxStepsNum >= 1 ? Math.round(maxStepsNum) : 8
  const expectedToolCalls = Math.min(Math.min(3, allTools.size), Math.max(0, effectiveMaxSteps - 1))
  const expectedSteps = expectedToolCalls + 1

  const instructionsSharePct =
    totalPromptTokens > 0 ? Math.round((instructionsTokens / totalPromptTokens) * 100) : 0
  const instructionsBilledTokens = instructionsTokens * expectedSteps

  const resolvedModel = resolveEffectiveModelItem(form, catalog)
  const inputPricePerMillion = resolvedModel.item?.pricing?.inputPerMillionUsd ?? null
  const instructionsCostPerRunUsd =
    inputPricePerMillion !== null
      ? multiplyMoney(restoreMoney(inputPricePerMillion), `${instructionsBilledTokens}e-6`)
      : null

  return {
    instructionsTokens,
    skillsTokens,
    toolsTokens,
    outcomeTokens,
    sampleTokens,
    totalPromptTokens,
    expectedSteps,
    instructionsSharePct,
    instructionsBilledTokens,
    instructionsCostPerRunUsd,
  }
}

export function parseSampleInputObject(raw: string): {
  state: 'empty' | 'valid' | 'invalid'
  value: Record<string, unknown> | null
} {
  const trimmed = raw.trim()
  if (!trimmed) return { state: 'empty', value: null }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { state: 'valid', value: parsed as Record<string, unknown> }
    }
    return { state: 'invalid', value: null }
  } catch {
    return { state: 'invalid', value: null }
  }
}

function schemaHasDotPath(schema: unknown, dotPath: string): boolean {
  const segments = dotPath.split('.').map((s) => s.trim())
  if (segments.length === 0 || segments.some((s) => !s)) return false
  let current: unknown = schema
  for (const segment of segments) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return false
    if ((current as Record<string, unknown>).type === 'array') {
      if (!/^\d+$/.test(segment)) return false
      current = (current as Record<string, unknown>).items
      continue
    }
    const props = (current as Record<string, unknown>).properties
    if (!props || typeof props !== 'object' || Array.isArray(props)) return false
    if (!Object.prototype.hasOwnProperty.call(props, segment)) return false
    current = (props as Record<string, unknown>)[segment]
  }
  return current !== undefined
}

/**
 * Checks whether a declared Caseload fact dot-path exists in the current
 * `sampleInput` (for `source === 'input'`) or `outcomeSchema` (for `payload`/`output`).
 * Paths address the same roots as the Caseload: `payload` is the whole proposal
 * envelope and a proposal run's `output` is `{ kind, proposal }`.
 */
export function hasFactPathInForm(form: AgentDefinitionFormState, fact: AgentFactView): boolean {
  const path = fact.path.trim()
  if (!path) return false
  if (fact.source === 'input') {
    const parsed = parseSampleInputObject(form.sampleInputText)
    if (!parsed.value) return false
    return resolvePath(parsed.value, path) !== undefined
  }
  if (fact.source === 'output' && form.resultKind === 'proposal') {
    return schemaHasDotPath({ type: 'object', properties: { kind: {}, proposal: form.outcomeSchema } }, path)
  }
  return schemaHasDotPath(form.outcomeSchema, path)
}
