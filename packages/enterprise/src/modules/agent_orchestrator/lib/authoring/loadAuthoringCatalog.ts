import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { createMoney, resolveCurrency, snapshotMoney, type Currency } from '@open-mercato/shared/lib/money'
import { countTokens } from '@open-mercato/shared/lib/ai/token-count'
import { getModules } from '@open-mercato/shared/lib/i18n/server'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { loadAllModuleTools } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-loader'
import { getToolRegistry } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-registry'
import type { AiToolDefinition } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/types'
import { llmProviderRegistry } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/llm-registry'
import { AiAgentRuntimeOverrideRepository } from '@open-mercato/ai-assistant/modules/ai_assistant/data/repositories/AiAgentRuntimeOverrideRepository'
import { createModelFactory } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/model-factory'
import {
  isProviderAllowedInEffective,
  isProviderModelAllowedInEffective,
  normalizeProviderId,
} from '@open-mercato/ai-assistant/modules/ai_assistant/lib/model-allowlist'
import type {
  AuthoringCatalogDto,
  CatalogAllowedActionItem,
  CatalogFeatureItem,
  CatalogModelItem,
  CatalogModelPricingDto,
  CatalogProviderItem,
  CatalogSkillItem,
  CatalogToolItem,
  ResolvedModelDefaultDto,
} from '../../components/authoring/types'
import { features as aoFeatures } from '../../acl'
import {
  listProviderAclFeatures,
  resolveEffectiveModelAllowlist,
  type CallerAclSnapshot,
} from './agentDefinitionValidation'
import { INTERNAL_AO_TOOL_IDS } from '../sdk/compileAgentDefinition'
import { ensureSkillsLoaded, listSkillEntries } from '../sdk/defineSkill'
import { loadActionVocabulary, resolveServerActionRisk } from '../runtime/actionVocabulary'
import {
  NATIVE_ATTACHMENT_LIMIT_CEILINGS,
  resolveEffectiveAttachmentLimits,
} from '../runtime/nativeAttachmentResolver'
import { resolveStaticPriceSchedule } from '../pricing/priceResolver'

export interface LoadAuthoringCatalogParams {
  container: AwilixContainer
  em: EntityManager
  tenantId: string
  organizationId: string
  callerAcl: CallerAclSnapshot
  translate?: (key: string, fallback?: string) => string
}

const INTERNAL_TOOL_SET: ReadonlySet<string> = new Set(INTERNAL_AO_TOOL_IDS)

function callerSatisfiesFeatures(
  callerAcl: CallerAclSnapshot,
  required: readonly string[] | undefined,
): boolean {
  if (!required || required.length === 0) return true
  return authorizeFeatures(required, {
    grantedFeatures: callerAcl.features,
    unrestricted: callerAcl.isSuperAdmin,
  })
}

export function isPermittedUiTool(
  tool: AiToolDefinition,
  callerAcl: CallerAclSnapshot,
): boolean {
  if (INTERNAL_TOOL_SET.has(tool.name)) return false
  if (tool.isMutation === true) return false
  if (Boolean(tool.agentRef)) return false
  return callerSatisfiesFeatures(callerAcl, tool.requiredFeatures)
}

async function buildAllowedActionsCatalog(
  translate: (key: string, fallback?: string) => string,
): Promise<CatalogAllowedActionItem[]> {
  const vocabulary = await loadActionVocabulary()
  if (!vocabulary.available) return []

  const commandLabelById = new Map<string, string>()
  const activityLabelById = new Map<string, string>()
  try {
    const [safeCommandsMod, activityRegistryMod] = await Promise.all([
      import('@open-mercato/core/modules/workflows/lib/workflow-safe-commands'),
      import('@open-mercato/core/modules/workflows/lib/activity-registry'),
    ])
    for (const cmd of safeCommandsMod.listWorkflowSafeCommands()) {
      const labelKey = (cmd as { labelKey?: string }).labelKey
      commandLabelById.set(cmd.commandId, labelKey ? translate(labelKey, cmd.commandId) : cmd.commandId)
    }
    for (const act of activityRegistryMod.listActivityTypes()) {
      const i18nKey = (act as { i18nKey?: string; label?: string }).i18nKey
      const fallback = (act as { label?: string }).label ?? act.id
      activityLabelById.set(act.id, i18nKey ? translate(i18nKey, fallback) : fallback)
    }
  } catch {
    // Fall back to raw action ids if metadata modules are unavailable.
  }

  const actions: CatalogAllowedActionItem[] = []

  for (const commandId of vocabulary.commandIds) {
    actions.push({
      id: commandId,
      kind: 'command',
      label: commandLabelById.get(commandId) ?? commandId,
      risk: resolveServerActionRisk(commandId),
    })
  }
  for (const activityId of vocabulary.activityTypeIds) {
    if (vocabulary.commandIds.has(activityId)) continue
    actions.push({
      id: activityId,
      kind: 'activity',
      label: activityLabelById.get(activityId) ?? activityId,
      risk: resolveServerActionRisk(activityId),
    })
  }

  actions.sort((a, b) => a.id.localeCompare(b.id))
  return actions
}

const defaultTranslate = (key: string, fallback?: string): string => fallback ?? key

function estimateToolDefinitionTokens(tool: AiToolDefinition): number {
  let text = `${tool.name}\n${tool.description ?? ''}`
  try {
    const schema = (tool as { inputSchema?: { shape?: Record<string, unknown> } }).inputSchema
    if (schema && typeof schema === 'object') {
      const shape = schema.shape
      if (shape && typeof shape === 'object') {
        text += `\n${Object.keys(shape).join(' ')}`
      }
    }
  } catch {
    // Ignore non-introspectable Zod schemas; name + description still gives a stable estimate.
  }
  return Math.max(20, countTokens(text) + 28)
}

function resolveModelPricing(providerId: string, modelId: string, currency: Currency | null): CatalogModelPricingDto | null {
  if (!currency) return null
  try {
    const schedule = resolveStaticPriceSchedule({ provider: providerId, model: modelId })
    if (!schedule) return null
    const inputRule = schedule.rules.find((r) => r.meter === 'input' && !r.when)
      ?? schedule.rules.find((r) => r.meter === 'input')
    const outputRule = schedule.rules.find((r) => r.meter === 'output' && !r.when)
      ?? schedule.rules.find((r) => r.meter === 'output')
    if (!inputRule || !outputRule) return null
    return {
      inputPerMillionUsd: snapshotMoney(createMoney(inputRule.usdPerMillion, currency)),
      outputPerMillionUsd: snapshotMoney(createMoney(outputRule.usdPerMillion, currency)),
    }
  } catch (err) {
    try {
      getTelemetryRuntime()?.reportError(err, {
        module: 'agent_orchestrator',
        code: 'agent_orchestrator.authoring_model_pricing_failed',
        attributes: { providerId, modelId },
      })
    } catch {
      // Telemetry reporting must not break authoring catalog reads.
    }
    return null
  }
}

async function listCallerPermittedFeatures(params: {
  container: AwilixContainer
  tenantId: string
  callerAcl: CallerAclSnapshot
}): Promise<CatalogFeatureItem[]> {
  const { callerAcl } = params
  const byId = new Map<string, CatalogFeatureItem>()
  for (const f of aoFeatures) {
    if (!f?.id) continue
    byId.set(f.id, { id: f.id, title: f.title ?? f.id, module: f.module ?? 'agent_orchestrator' })
  }
  try {
    const modules = getModules()
    for (const mod of modules || []) {
      const modId = String((mod as { id?: string }).id ?? '')
      const features = (mod as { features?: Array<{ id?: string; title?: string; module?: string }> }).features || []
      for (const feat of features) {
        if (typeof feat?.id !== 'string' || !feat.id.trim() || byId.has(feat.id)) continue
        byId.set(feat.id, {
          id: feat.id,
          title: typeof feat.title === 'string' && feat.title ? feat.title : feat.id,
          module: typeof feat.module === 'string' && feat.module ? feat.module : modId,
        })
      }
    }
  } catch {
    // Module registry may not be hydrated in unit tests; AO features still populate.
  }
  for (const feature of await listProviderAclFeatures(params)) {
    if (byId.has(feature.id)) continue
    byId.set(feature.id, { id: feature.id, title: feature.title || feature.id, module: feature.module || '' })
  }
  const subject = { grantedFeatures: callerAcl.features, unrestricted: callerAcl.isSuperAdmin }
  return Array.from(byId.values())
    .filter((f) => authorizeFeatures([f.id], subject))
    .sort((a, b) => a.module.localeCompare(b.module) || a.id.localeCompare(b.id))
}

/**
 * Shared server-side loader for the ACL-filtered authoring catalog:
 * caller-permitted read-only tools, skills whose contributed tools are all
 * permitted, active workflow-safe `allowedActions`, and configured allowlisted
 * providers/models plus best-effort `resolvedDefault`.
 */
export async function loadAuthoringCatalog(
  params: LoadAuthoringCatalogParams,
): Promise<AuthoringCatalogDto> {
  const translate = params.translate ?? defaultTranslate
  const [, , allowlistState] = await Promise.all([
    loadAllModuleTools(),
    ensureSkillsLoaded(),
    resolveEffectiveModelAllowlist({
      em: params.em,
      tenantId: params.tenantId,
      organizationId: params.organizationId,
    }),
  ])

  const registry = getToolRegistry()
  const allToolsMap = registry.getTools()
  const tools: CatalogToolItem[] = []

  for (const tool of allToolsMap.values()) {
    const typed = tool as AiToolDefinition & { moduleId?: string; label?: string }
    if (!isPermittedUiTool(typed, params.callerAcl)) continue
    const moduleId = typed.moduleId ?? typed.name.split(/[._]/)[0] ?? 'core'
    tools.push({
      id: typed.name,
      moduleId,
      label: typed.label ?? typed.name,
      description: typed.description ?? '',
      requiredFeatures: Array.isArray(typed.requiredFeatures) ? [...typed.requiredFeatures] : [],
      estimatedTokens: estimateToolDefinitionTokens(typed),
    })
  }
  tools.sort((a, b) => a.moduleId.localeCompare(b.moduleId) || a.id.localeCompare(b.id))

  const skills: CatalogSkillItem[] = listSkillEntries()
    .filter((skill) =>
      skill.tools.every((toolId) => {
        const tool = allToolsMap.get(toolId) as AiToolDefinition | undefined
        return tool !== undefined && isPermittedUiTool(tool, params.callerAcl)
      }),
    )
    .map((skill) => ({
      id: skill.id,
      label: skill.label,
      description: skill.description,
      tools: [...skill.tools],
      estimatedTokens: countTokens(`## Skill: ${skill.label}\n${skill.instructions}`),
    }))
    .sort((a, b) => a.id.localeCompare(b.id))

  const allowedActions = await buildAllowedActionsCatalog(translate)

  let pricingCurrency: Currency | null = null
  try {
    pricingCurrency = await resolveCurrency(params.container, {
      code: 'USD',
      tenantId: params.tenantId,
      organizationId: params.organizationId,
    })
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, {
      module: 'agent_orchestrator',
      code: 'agent_orchestrator.authoring_pricing_currency_unavailable',
    })
  }

  const providers: CatalogProviderItem[] = llmProviderRegistry
    .list()
    .filter(
      (provider) =>
        provider.isConfigured(process.env) &&
        isProviderAllowedInEffective(allowlistState.effective, provider.id),
    )
    .map((provider) => {
      const configuredModels = provider.defaultModels ?? []
      const allowlistModels =
        allowlistState.effective.modelsByProvider[provider.id] ??
        allowlistState.effective.modelsByProvider[normalizeProviderId(provider.id)]
      const baseModelsById = new Map<string, CatalogModelItem>()
      for (const model of configuredModels) {
        const pricing = resolveModelPricing(provider.id, model.id, pricingCurrency)
        baseModelsById.set(model.id, {
          id: model.id,
          label: model.name || model.id,
          ...(Array.isArray(model.tags) && model.tags.length > 0 ? { tags: [...model.tags] } : {}),
          ...(Array.isArray(model.inputModalities) && model.inputModalities.length > 0
            ? { inputModalities: [...model.inputModalities] }
            : {}),
          ...(pricing ? { pricing } : {}),
        })
      }
      if (baseModelsById.size === 0 && !allowlistModels && provider.defaultModel) {
        const pricing = resolveModelPricing(provider.id, provider.defaultModel, pricingCurrency)
        baseModelsById.set(provider.defaultModel, {
          id: provider.defaultModel,
          label: provider.defaultModel,
          ...(pricing ? { pricing } : {}),
        })
      }
      for (const allowedId of allowlistModels ?? []) {
        if (!baseModelsById.has(allowedId)) {
          const pricing = resolveModelPricing(provider.id, allowedId, pricingCurrency)
          baseModelsById.set(allowedId, {
            id: allowedId,
            label: allowedId,
            ...(pricing ? { pricing } : {}),
          })
        }
      }
      const baseModels = Array.from(baseModelsById.values())
      const filteredModels = baseModels.filter((m) =>
        isProviderModelAllowedInEffective(allowlistState.effective, provider.id, m.id),
      )
      const defaultModel =
        provider.defaultModel && filteredModels.some((m) => m.id === provider.defaultModel)
          ? provider.defaultModel
          : filteredModels[0]?.id ?? null
      return {
        id: provider.id,
        label: provider.name || provider.id,
        defaultModel,
        models: filteredModels,
      }
    })

  let resolvedDefault: ResolvedModelDefaultDto | null = null
  try {
    const overrideRepo = new AiAgentRuntimeOverrideRepository(params.em)
    const overrideRow = await overrideRepo.getDefault({
      tenantId: params.tenantId,
      organizationId: params.organizationId,
      agentId: null,
    })
    const tenantOverride = overrideRow
      ? {
          providerId: overrideRow.providerId ?? null,
          modelId: overrideRow.modelId ?? null,
          baseURL: overrideRow.baseUrl ?? null,
        }
      : undefined
    const factory = createModelFactory(params.container)
    const defaultResolution = factory.resolveModel({
      moduleId: 'agent_orchestrator',
      tenantAllowlist: allowlistState.tenantSnapshot,
      tenantOverride,
    })
    resolvedDefault = {
      providerId: defaultResolution.providerId,
      modelId: defaultResolution.modelId,
      source: defaultResolution.source,
    }
  } catch {
    // Best-effort preview: unconfigured providers or unavailable runtime settings leave resolvedDefault null.
    resolvedDefault = null
  }

  const availableFeatures = await listCallerPermittedFeatures(params)
  const attachmentLimits = {
    defaults: resolveEffectiveAttachmentLimits(null),
    ceilings: { ...NATIVE_ATTACHMENT_LIMIT_CEILINGS },
  }

  return {
    tools,
    skills,
    allowedActions,
    providers,
    resolvedDefault,
    availableFeatures,
    attachmentLimits,
  }
}
