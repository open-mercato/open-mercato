import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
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
import {
  AGENTS_AUTHOR_FEATURE,
  loadCallerAcl,
  resolveEffectiveModelAllowlist,
  type CallerAclSnapshot,
} from '../../../lib/authoring/agentDefinitionValidation'
import { INTERNAL_AO_TOOL_IDS } from '../../../lib/sdk/compileAgentDefinition'
import { ensureSkillsLoaded, listSkillEntries } from '../../../lib/sdk/defineSkill'
import { loadActionVocabulary, resolveServerActionRisk } from '../../../lib/runtime/actionVocabulary'
import {
  agentDefErrorSchema,
  resolveAgentDefinitionRequestScope,
  type AgentDefHandlerContext,
} from '../helpers'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: [AGENTS_AUTHOR_FEATURE] },
}

const INTERNAL_TOOL_SET: ReadonlySet<string> = new Set(INTERNAL_AO_TOOL_IDS)

function callerSatisfiesFeatures(callerAcl: CallerAclSnapshot, required: readonly string[] | undefined): boolean {
  if (!required || required.length === 0) return true
  return authorizeFeatures(required, {
    grantedFeatures: callerAcl.features,
    unrestricted: callerAcl.isSuperAdmin,
  })
}

function isPermittedUiTool(tool: AiToolDefinition, callerAcl: CallerAclSnapshot): boolean {
  if (INTERNAL_TOOL_SET.has(tool.name)) return false
  if (tool.isMutation === true) return false
  if (Boolean(tool.agentRef)) return false
  return callerSatisfiesFeatures(callerAcl, tool.requiredFeatures)
}

async function buildAllowedActionsCatalog(
  translate: (key: string, fallback?: string) => string,
): Promise<Array<{ id: string; kind: 'command' | 'activity'; label: string; risk: 'low' | 'medium' | 'high' | null }>> {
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

  const actions: Array<{
    id: string
    kind: 'command' | 'activity'
    label: string
    risk: 'low' | 'medium' | 'high' | null
  }> = []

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

export async function GET(req: Request, ctx: AgentDefHandlerContext = {}) {
  const resolved = await resolveAgentDefinitionRequestScope(req, ctx)
  if (!resolved.ok) return resolved.response

  const em = (resolved.container.resolve('em') as EntityManager).fork()
  const [, , callerAcl, allowlistState, translations] = await Promise.all([
    loadAllModuleTools(),
    ensureSkillsLoaded(),
    loadCallerAcl({
      container: resolved.container,
      auth: resolved.auth,
      tenantId: resolved.tenantId,
      organizationId: resolved.organizationId,
    }),
    resolveEffectiveModelAllowlist({
      em,
      tenantId: resolved.tenantId,
      organizationId: resolved.organizationId,
    }),
    resolveTranslations(),
  ])

  const registry = getToolRegistry()
  const allToolsMap = registry.getTools()
  const permittedToolsById = new Map<string, AiToolDefinition>()
  const tools: Array<{
    id: string
    moduleId: string
    label: string
    description: string
    requiredFeatures: string[]
  }> = []

  for (const tool of allToolsMap.values()) {
    const typed = tool as AiToolDefinition & { moduleId?: string; label?: string }
    if (!isPermittedUiTool(typed, callerAcl)) continue
    permittedToolsById.set(typed.name, typed)
    const moduleId = typed.moduleId ?? typed.name.split(/[._]/)[0] ?? 'core'
    tools.push({
      id: typed.name,
      moduleId,
      label: typed.label ?? typed.name,
      description: typed.description ?? '',
      requiredFeatures: Array.isArray(typed.requiredFeatures) ? [...typed.requiredFeatures] : [],
    })
  }
  tools.sort((a, b) => a.moduleId.localeCompare(b.moduleId) || a.id.localeCompare(b.id))

  const skills = listSkillEntries()
    .filter((skill) =>
      skill.tools.every((toolId) => {
        const tool = allToolsMap.get(toolId) as AiToolDefinition | undefined
        return tool !== undefined && isPermittedUiTool(tool, callerAcl)
      }),
    )
    .map((skill) => ({
      id: skill.id,
      label: skill.label,
      description: skill.description,
      tools: [...skill.tools],
    }))
    .sort((a, b) => a.id.localeCompare(b.id))

  const allowedActions = await buildAllowedActionsCatalog(translations.translate)

  const providers = llmProviderRegistry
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
      const baseModelsById = new Map<string, { id: string; label: string }>()
      for (const model of configuredModels) {
        baseModelsById.set(model.id, { id: model.id, label: model.name || model.id })
      }
      if (baseModelsById.size === 0 && !allowlistModels && provider.defaultModel) {
        baseModelsById.set(provider.defaultModel, { id: provider.defaultModel, label: provider.defaultModel })
      }
      for (const allowedId of allowlistModels ?? []) {
        if (!baseModelsById.has(allowedId)) {
          baseModelsById.set(allowedId, { id: allowedId, label: allowedId })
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

  let resolvedDefault: {
    providerId: string
    modelId: string
    source: string
  } | null = null
  try {
    const overrideRepo = new AiAgentRuntimeOverrideRepository(em)
    const overrideRow = await overrideRepo.getDefault({
      tenantId: resolved.tenantId,
      organizationId: resolved.organizationId,
      agentId: null,
    })
    const tenantOverride = overrideRow
      ? {
          providerId: overrideRow.providerId ?? null,
          modelId: overrideRow.modelId ?? null,
          baseURL: overrideRow.baseUrl ?? null,
        }
      : undefined
    const factory = createModelFactory(resolved.container)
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

  return NextResponse.json({
    tools,
    skills,
    allowedActions,
    providers,
    resolvedDefault,
  })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Agent Orchestrator',
  summary: 'Authoring catalog for UI-defined agents',
  methods: {
    GET: {
      summary: 'Return caller-permitted read-only tools, skills, allowed actions, and configured allowlisted providers/models',
      responses: [
        {
          status: 200,
          description: 'Authoring catalog',
          schema: z.object({
            tools: z.array(
              z.object({
                id: z.string(),
                moduleId: z.string(),
                label: z.string(),
                description: z.string(),
                requiredFeatures: z.array(z.string()),
              }),
            ),
            skills: z.array(
              z.object({
                id: z.string(),
                label: z.string(),
                description: z.string(),
                tools: z.array(z.string()),
              }),
            ),
            allowedActions: z.array(
              z.object({
                id: z.string(),
                kind: z.enum(['command', 'activity']),
                label: z.string(),
                risk: z.enum(['low', 'medium', 'high']).nullable(),
              }),
            ),
            providers: z.array(
              z.object({
                id: z.string(),
                label: z.string(),
                defaultModel: z.string().nullable().optional(),
                models: z.array(z.object({ id: z.string(), label: z.string() })),
              }),
            ),
            resolvedDefault: z
              .object({
                providerId: z.string(),
                modelId: z.string(),
                source: z.string(),
              })
              .nullable(),
          }),
        },
      ],
      errors: [
        { status: 400, description: 'Single organization selection required (`organization_scope_required`)', schema: agentDefErrorSchema },
        { status: 401, description: 'Unauthorized', schema: agentDefErrorSchema },
        { status: 403, description: 'Missing agent_orchestrator.agents.author', schema: agentDefErrorSchema },
      ],
    },
  },
}
