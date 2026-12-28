import { NextResponse, type NextRequest } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { readOptimisticLockExpected } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import {
  AiMcpToolPolicyRepository,
  MCP_TOOL_POLICY_RESOURCE_KIND,
  buildMcpToolPolicyResourceId,
} from '../../data/repositories/AiMcpToolPolicyRepository'
import '../../commands/mcp-tool-policies'
import {
  MCP_TOOL_POLICY_MANAGE_FEATURE,
  MCP_TOOL_POLICY_SAVE_COMMAND_ID,
  type SaveMcpToolPolicyInput,
  type SaveMcpToolPolicyResult,
} from '../../commands/mcp-tool-policies'
import { hasRequiredFeatures } from '../../lib/auth'
import { filterRunnableAgentTools } from '../../lib/mcp-agent-tool-results'
import {
  isMutationModeWithinCeiling,
  resolveMcpExposureConfig,
  resolveToolHiddenReason,
  resolveToolMutationMode,
  type McpExposureConfig,
  type McpMutationMode,
  type McpToolHiddenReason,
} from '../../lib/mcp-exposure'
import { resolveMcpPolicyRequestScope, type ResolvedMcpPolicyRequestScope } from '../../lib/mcp-policy-scope'
import {
  isToolStaticallyDestructive,
  loadEffectiveMcpPolicyContext,
} from '../../lib/mcp-tool-policies'
import { loadAllModuleTools } from '../../lib/tool-loader'
import { getToolRegistry } from '../../lib/tool-registry'
import type { AiToolDefinition } from '../../lib/types'

const logger = createLogger('ai_assistant').child({ component: 'api/mcp-policies' })

const mutationModeSchema = z.enum(['deny', 'approval', 'direct'])

const putMcpPoliciesBodySchema = z
  .object({
    overrides: z.record(z.string().min(1).max(160), mutationModeSchema.nullable()),
    confirmDestructiveDirect: z.array(z.string().min(1).max(160)).optional(),
  })
  .strict()

const policyToolSchema = z.object({
  name: z.string(),
  displayName: z.string(),
  description: z.string(),
  module: z.string(),
  isMutation: z.boolean(),
  isDestructive: z.boolean(),
  approvalRefused: z.boolean(),
  explicitDirectOnly: z.boolean(),
  externalWriteEligible: z.boolean(),
  requiredFeatures: z.array(z.string()),
  agentRef: z.object({ agentId: z.string(), engine: z.string() }).nullable(),
  exposed: z.boolean(),
  hiddenReason: z
    .enum(['expose_false', 'denylist', 'not_allowlisted', 'mutation_mode', 'agent_tools_off', 'agent_unavailable'])
    .nullable(),
  effectiveMutationMode: mutationModeSchema.nullable(),
  storedOverride: mutationModeSchema.nullable(),
  inheritedTenantOverride: mutationModeSchema.nullable().optional(),
  mutationModeSource: z.enum(['tool_override', 'tenant_override', 'env', 'default']).nullable(),
  cappedByCeiling: z.boolean(),
  allowedMutationModes: z.array(mutationModeSchema),
})

const getMcpPoliciesResponseSchema = z.object({
  scope: z.object({
    kind: z.enum(['tenant', 'organization']),
    organizationId: z.string().nullable(),
    organizationName: z.string().nullable(),
  }),
  envDefault: mutationModeSchema,
  envDefaultSource: z.enum(['env', 'default']),
  envCeiling: mutationModeSchema.nullable(),
  envCeilingSource: z.enum(['env', 'env_deny_implicit']).nullable(),
  envCeilingInvalid: z.boolean(),
  allowlist: z.array(z.string()).nullable(),
  denylist: z.array(z.string()),
  agentToolsEnabled: z.boolean(),
  canManage: z.boolean(),
  updatedAt: z.string().nullable(),
  counts: z.object({
    direct: z.number().int().nonnegative(),
    directDestructive: z.number().int().nonnegative(),
    approval: z.number().int().nonnegative(),
    deny: z.number().int().nonnegative(),
    hiddenByExposure: z.number().int().nonnegative(),
    readOnly: z.number().int().nonnegative(),
  }),
  tools: z.array(policyToolSchema),
})

const putMcpPoliciesResponseSchema = getMcpPoliciesResponseSchema.extend({
  ok: z.literal(true),
  actionLogId: z.string().nullable(),
  undoToken: z.string().nullable().optional(),
})

const deleteMcpPoliciesResponseSchema = z.object({
  ok: z.literal(true),
  cleared: z.number().int().nonnegative(),
  updatedAt: z.string().nullable(),
  actionLogId: z.string().nullable(),
  undoToken: z.string().nullable().optional(),
})

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['ai_assistant.view'] },
  PUT: { requireAuth: true, requireFeatures: [MCP_TOOL_POLICY_MANAGE_FEATURE] },
  DELETE: { requireAuth: true, requireFeatures: [MCP_TOOL_POLICY_MANAGE_FEATURE] },
}

export const openApi: OpenApiRouteDoc = {
  tag: 'AI Assistant',
  summary: 'Manage per-tool MCP mutation modes',
  methods: {
    GET: {
      summary: 'List per-tool MCP mutation policies and effective exposure for the active scope',
      responses: [{ status: 200, description: 'Current MCP tool policy snapshot.', schema: getMcpPoliciesResponseSchema }],
      errors: [
        { status: 400, description: 'Missing tenant context.' },
        { status: 401, description: 'Unauthenticated.' },
        { status: 403, description: 'Forbidden.' },
        { status: 422, description: 'Invalid organization selection.' },
        { status: 500, description: 'Unexpected server error.' },
      ],
    },
    PUT: {
      summary: 'Merge-patch per-tool MCP mutation overrides for the active tenant or organization scope',
      requestBody: { contentType: 'application/json', schema: putMcpPoliciesBodySchema },
      responses: [{ status: 200, description: 'Updated MCP tool policy snapshot.', schema: putMcpPoliciesResponseSchema }],
      errors: [
        { status: 400, description: 'Validation error, ceiling violation, or missing destructive confirmation.' },
        { status: 401, description: 'Unauthenticated.' },
        { status: 403, description: 'Missing ai_assistant.mcp_policies.manage or tenant-wide authority.' },
        { status: 409, description: 'Optimistic lock conflict.' },
        { status: 422, description: 'Invalid organization selection.' },
        { status: 500, description: 'Unexpected server error.' },
      ],
    },
    DELETE: {
      summary: 'Reset all per-tool MCP mutation overrides for the active tenant or organization scope',
      responses: [{ status: 200, description: 'Reset summary.', schema: deleteMcpPoliciesResponseSchema }],
      errors: [
        { status: 400, description: 'Missing tenant context.' },
        { status: 401, description: 'Unauthenticated.' },
        { status: 403, description: 'Missing ai_assistant.mcp_policies.manage or tenant-wide authority.' },
        { status: 409, description: 'Optimistic lock conflict.' },
        { status: 422, description: 'Invalid organization selection.' },
        { status: 500, description: 'Unexpected server error.' },
      ],
    },
  },
}

type HiddenReason = McpToolHiddenReason | 'agent_unavailable'

function moduleOf(toolName: string): string {
  return toolName.split('.')[0] || 'other'
}

function allowedModesForTool(
  tool: AiToolDefinition,
  envConfig: McpExposureConfig,
): McpMutationMode[] {
  if (tool.isMutation !== true) return []
  const ceiling = envConfig.maxMutationModeInvalid ? 'deny' : (envConfig.maxMutationMode ?? null)
  const approvalRefused = tool.mcp?.approvalMode === 'refuse'
  const ordered: McpMutationMode[] = ['deny', 'approval', 'direct']
  return ordered.filter((mode) => {
    if (approvalRefused && mode === 'approval') return false
    if (envConfig.maxMutationModeInvalid) return mode === 'deny'
    return isMutationModeWithinCeiling(mode, ceiling)
  })
}

async function buildMcpPoliciesSnapshot(params: {
  container: AwilixContainer
  resolvedScope: ResolvedMcpPolicyRequestScope
  auth: NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>
  bypassCache?: boolean
}) {
  const { container, resolvedScope, auth, bypassCache = false } = params
  const envConfig = resolveMcpExposureConfig(process.env, {})
  await loadAllModuleTools()
  const allTools = Array.from(getToolRegistry().getTools().values()) as AiToolDefinition[]

  let visibleTools = allTools
  if (!resolvedScope.canManage) {
    const rbacService = container.resolve<RbacService>('rbacService')
    const acl = await rbacService.loadAcl(auth.sub, {
      tenantId: resolvedScope.tenantId,
      organizationId: resolvedScope.organizationId,
    })
    visibleTools = allTools.filter((tool) =>
      hasRequiredFeatures(tool.requiredFeatures, acl.features, acl.isSuperAdmin, rbacService),
    )
  }

  const effectiveCtx = await loadEffectiveMcpPolicyContext(container, {
    tenantId: resolvedScope.tenantId,
    organizationId: resolvedScope.organizationId,
    envConfig,
    bypassCache,
    includeWatermark: true,
  })
  if (!effectiveCtx.ok) {
    throw new Error('[internal] Failed to load MCP tool policies')
  }

  const reasons = new Map<string, HiddenReason | null>(
    visibleTools.map((tool) => [tool.name, resolveToolHiddenReason(tool, envConfig, effectiveCtx.policy)]),
  )
  const exposedAgentTools = visibleTools.filter((tool) => tool.agentRef && reasons.get(tool.name) === null)
  const runnableAgentToolNames = new Set(
    (await filterRunnableAgentTools(exposedAgentTools, container)).map((tool) => tool.name),
  )
  for (const tool of exposedAgentTools) {
    if (!runnableAgentToolNames.has(tool.name)) reasons.set(tool.name, 'agent_unavailable')
  }

  const counts = {
    direct: 0,
    directDestructive: 0,
    approval: 0,
    deny: 0,
    hiddenByExposure: 0,
    readOnly: 0,
  }

  const tools = visibleTools
    .map((tool) => {
      const isMutation = tool.isMutation === true
      const isDestructive = isToolStaticallyDestructive(tool)
      const approvalRefused = isMutation && tool.mcp?.approvalMode === 'refuse'
      const explicitDirectOnly = tool.mcp?.explicitDirectOnly === true
      const externalWriteEligible =
        isMutation &&
        tool.external?.expose === true &&
        tool.external?.allowMutation === true &&
        !isDestructive
      const hiddenReason = reasons.get(tool.name) ?? null
      const exposed = hiddenReason === null
      const resolved = isMutation ? resolveToolMutationMode(tool, effectiveCtx.policy) : null
      const effectiveMutationMode = resolved?.effective ?? null
      const exactScopeOverrides =
        resolvedScope.organizationId === null
          ? (effectiveCtx.policy.tenantOverrides ?? {})
          : (effectiveCtx.policy.orgOverrides ?? {})
      const storedOverride = isMutation ? (exactScopeOverrides[tool.name] ?? null) : null
      const inheritedTenantOverride =
        isMutation && resolvedScope.organizationId !== null
          ? (effectiveCtx.policy.tenantOverrides?.[tool.name] ?? null)
          : null
      const mutationModeSource = resolved
        ? resolved.source === 'cli'
          ? 'env'
          : resolved.source
        : null
      const cappedByCeiling = resolved?.cappedByCeiling === true

      if (!isMutation) {
        counts.readOnly += 1
      } else if (
        hiddenReason === 'expose_false' ||
        hiddenReason === 'not_allowlisted' ||
        hiddenReason === 'denylist'
      ) {
        counts.hiddenByExposure += 1
      } else if (effectiveMutationMode === 'direct') {
        counts.direct += 1
        if (isDestructive) counts.directDestructive += 1
      } else if (effectiveMutationMode === 'approval') {
        counts.approval += 1
      } else {
        counts.deny += 1
      }

      return {
        name: tool.name,
        displayName: tool.displayName ?? tool.name,
        description: tool.description,
        module: moduleOf(tool.name),
        isMutation,
        isDestructive,
        approvalRefused,
        explicitDirectOnly,
        externalWriteEligible,
        requiredFeatures: [...(tool.requiredFeatures ?? [])],
        agentRef: tool.agentRef ? { agentId: tool.agentRef.agentId, engine: tool.agentRef.engine } : null,
        exposed,
        hiddenReason,
        effectiveMutationMode,
        storedOverride,
        inheritedTenantOverride,
        mutationModeSource,
        cappedByCeiling,
        allowedMutationModes: allowedModesForTool(tool, envConfig),
      }
    })
    .sort((left, right) => left.name.localeCompare(right.name))

  const envCeiling = envConfig.maxMutationModeInvalid ? 'deny' : (envConfig.maxMutationMode ?? null)
  const envCeilingSource = envConfig.maxMutationModeInvalid
    ? null
    : envConfig.maxMutationModeSource === 'env' || envConfig.maxMutationModeSource === 'env_deny_implicit'
      ? envConfig.maxMutationModeSource
      : null

  return {
    scope: {
      kind: resolvedScope.organizationId === null ? ('tenant' as const) : ('organization' as const),
      organizationId: resolvedScope.organizationId,
      organizationName: resolvedScope.organizationName,
    },
    envDefault: envConfig.mutationMode,
    envDefaultSource: envConfig.mutationModeSource === 'env' ? ('env' as const) : ('default' as const),
    envCeiling,
    envCeilingSource,
    envCeilingInvalid: envConfig.maxMutationModeInvalid === true,
    allowlist: envConfig.allow,
    denylist: envConfig.deny,
    agentToolsEnabled: envConfig.includeAgentTools,
    canManage: resolvedScope.canManage,
    updatedAt: effectiveCtx.updatedAt,
    counts,
    tools,
  }
}

const MCP_POLICY_ERROR_CODES = {
  GET: 'ai_assistant.mcp_policies_get_failed',
  PUT: 'ai_assistant.mcp_policies_put_failed',
  DELETE: 'ai_assistant.mcp_policies_delete_failed',
} as const

type McpPoliciesRouteContext = {
  auth?: AuthContext | null
}

async function handleError(error: unknown, method: keyof typeof MCP_POLICY_ERROR_CODES): Promise<NextResponse> {
  if (isCrudHttpError(error)) {
    return NextResponse.json(error.body, {
      status: error.status,
      ...(error.headers ? { headers: error.headers } : {}),
    })
  }
  const interceptorRejection = getCommandInterceptorHttpRejection(error)
  if (interceptorRejection) {
    return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
  }
  logger.error(`MCP policies ${method} failed`, { err: error })
  reportTelemetryError(error, {
    module: 'ai_assistant',
    code: MCP_POLICY_ERROR_CODES[method],
  })
  const { translate } = await resolveTranslations()
  return NextResponse.json({ error: translate('ai_assistant.mcpPolicies.errors.internal', 'Internal server error') }, { status: 500 })
}

export async function GET(req: NextRequest, context?: McpPoliciesRouteContext) {
  const auth = context?.auth === undefined ? await getAuthFromRequest(req) : context.auth
  if (!auth) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('ai_assistant.mcpPolicies.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }

  try {
    const container = await createRequestContainer()
    const resolvedScope = await resolveMcpPolicyRequestScope({
      container,
      auth,
      request: req,
      requireManage: false,
      loadOrganizationName: true,
    })
    const snapshot = await buildMcpPoliciesSnapshot({
      container,
      resolvedScope,
      auth,
      bypassCache: false,
    })
    return NextResponse.json(snapshot)
  } catch (error) {
    return handleError(error, 'GET')
  }
}

export async function PUT(req: NextRequest, context?: McpPoliciesRouteContext) {
  const auth = context?.auth === undefined ? await getAuthFromRequest(req) : context.auth
  if (!auth) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('ai_assistant.mcpPolicies.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }

  try {
    const container = await createRequestContainer()
    const { translate } = await resolveTranslations()
    const resolvedScope = await resolveMcpPolicyRequestScope({
      container,
      auth,
      request: req,
      requireManage: true,
      loadOrganizationName: true,
    })

    const rawBody = await readJsonSafe<unknown>(req)
    const parsed = putMcpPoliciesBodySchema.safeParse(rawBody)
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: translate('ai_assistant.mcpPolicies.errors.invalidPayload', 'Invalid MCP tool policy payload.'),
          code: 'invalid_payload',
          details: parsed.error.flatten(),
        },
        { status: 400 },
      )
    }

    await loadAllModuleTools()
    const registry = getToolRegistry()
    const envConfig = resolveMcpExposureConfig(process.env, {})
    const envCeiling = envConfig.maxMutationModeInvalid ? 'deny' : (envConfig.maxMutationMode ?? null)

    const em = container.resolve<EntityManager>('em')
    // Fork with a cleared identity map so destructive-transition checks read fresh committed DB state.
    const cleanEm = typeof em.fork === 'function' ? em.fork({ clear: true }) : em
    const repo = new AiMcpToolPolicyRepository(cleanEm)
    const currentExactOverrides = await repo.loadExactScopeOverrides(
      { tenantId: resolvedScope.tenantId, organizationId: resolvedScope.organizationId },
      cleanEm,
    )

    const confirmSet = new Set(parsed.data.confirmDestructiveDirect ?? [])

    for (const [toolName, requestedMode] of Object.entries(parsed.data.overrides)) {
      const tool = registry.getTool(toolName) as AiToolDefinition | undefined
      if (!tool) {
        throw new CrudHttpError(400, {
          error: translate('ai_assistant.mcpPolicies.errors.unknownTool', 'Unknown MCP tool "{tool}".', { tool: toolName }),
          code: 'unknown_tool',
          toolName,
        })
      }
      if (tool.isMutation !== true) {
        throw new CrudHttpError(400, {
          error: translate(
            'ai_assistant.mcpPolicies.errors.notAMutationTool',
            'Tool "{tool}" is read-only and cannot have a mutation policy override.',
            { tool: toolName },
          ),
          code: 'not_a_mutation_tool',
          toolName,
        })
      }

      if (requestedMode === null) continue

      if (requestedMode === 'approval' && tool.mcp?.approvalMode === 'refuse') {
        throw new CrudHttpError(400, {
          error: translate(
            'ai_assistant.mcpPolicies.errors.approvalNotSupported',
            'Tool "{tool}" does not support approval mode.',
            { tool: toolName },
          ),
          code: 'approval_not_supported',
          toolName,
        })
      }

      if (envConfig.maxMutationModeInvalid || !isMutationModeWithinCeiling(requestedMode, envCeiling)) {
        throw new CrudHttpError(400, {
          error: translate(
            'ai_assistant.mcpPolicies.errors.exceedsEnvCeilingTool',
            'Mode "{mode}" for tool "{tool}" exceeds the server ceiling "{ceiling}".',
            { tool: toolName, mode: requestedMode, ceiling: envCeiling ?? 'deny' },
          ),
          code: 'exceeds_env_ceiling',
          toolName,
        })
      }

      const needsConfirmation =
        requestedMode === 'direct' &&
        (isToolStaticallyDestructive(tool) || tool.mcp?.explicitDirectOnly === true) &&
        currentExactOverrides[toolName] !== 'direct'
      if (needsConfirmation && !confirmSet.has(toolName)) {
        throw new CrudHttpError(400, {
          error: translate(
            'ai_assistant.mcpPolicies.errors.destructiveConfirmationRequired',
            'Explicit confirmation is required before enabling Direct mode for high-risk tool "{tool}".',
            { tool: toolName },
          ),
          code: 'destructive_confirmation_required',
          toolName,
        })
      }
    }

    const resourceId = buildMcpToolPolicyResourceId({
      tenantId: resolvedScope.tenantId,
      organizationId: resolvedScope.organizationId,
    })
    const commandScope =
      resolvedScope.organizationId === null
        ? { ...resolvedScope.scope, selectedId: null }
        : resolvedScope.scope

    const guard = await runRouteMutationGuards({
      container,
      req,
      auth: {
        userId: auth.sub,
        tenantId: resolvedScope.tenantId,
        organizationId: resolvedScope.organizationId,
        organizationScope: commandScope,
      },
      input: {
        resourceKind: MCP_TOOL_POLICY_RESOURCE_KIND,
        resourceId,
        operation: 'update',
        mutationPayload: parsed.data,
      },
    })
    if (!guard.ok) return guard.response

    const commandBus = container.resolve<CommandBus>('commandBus')
    const expectedUpdatedAt = readOptimisticLockExpected(req)
    const commandCtx: CommandRuntimeContext = {
      container,
      auth,
      organizationScope: commandScope,
      selectedOrganizationId: resolvedScope.organizationId,
      organizationIds: commandScope.filterIds,
      tenantId: resolvedScope.tenantId,
      request: req,
    }

    const { logEntry } = await commandBus.execute<SaveMcpToolPolicyInput, SaveMcpToolPolicyResult>(
      MCP_TOOL_POLICY_SAVE_COMMAND_ID,
      {
        input: {
          tenantId: resolvedScope.tenantId,
          organizationId: resolvedScope.organizationId,
          overrides: parsed.data.overrides,
          expectedUpdatedAt,
        },
        ctx: commandCtx,
      },
    )

    await guard.runAfterSuccess(resourceId)

    const snapshot = await buildMcpPoliciesSnapshot({
      container,
      resolvedScope,
      auth,
      bypassCache: true,
    })

    return NextResponse.json({
      ...snapshot,
      ok: true as const,
      actionLogId: logEntry?.id ?? null,
      undoToken: logEntry?.undoToken ?? null,
    })
  } catch (error) {
    return handleError(error, 'PUT')
  }
}

export async function DELETE(req: NextRequest, context?: McpPoliciesRouteContext) {
  const auth = context?.auth === undefined ? await getAuthFromRequest(req) : context.auth
  if (!auth) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('ai_assistant.mcpPolicies.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }

  try {
    const container = await createRequestContainer()
    const resolvedScope = await resolveMcpPolicyRequestScope({
      container,
      auth,
      request: req,
      requireManage: true,
      loadOrganizationName: false,
    })

    const resourceId = buildMcpToolPolicyResourceId({
      tenantId: resolvedScope.tenantId,
      organizationId: resolvedScope.organizationId,
    })
    const commandScope =
      resolvedScope.organizationId === null
        ? { ...resolvedScope.scope, selectedId: null }
        : resolvedScope.scope

    const guard = await runRouteMutationGuards({
      container,
      req,
      auth: {
        userId: auth.sub,
        tenantId: resolvedScope.tenantId,
        organizationId: resolvedScope.organizationId,
        organizationScope: commandScope,
      },
      input: {
        resourceKind: MCP_TOOL_POLICY_RESOURCE_KIND,
        resourceId,
        operation: 'delete',
        mutationPayload: { resetAll: true },
      },
    })
    if (!guard.ok) return guard.response

    const commandBus = container.resolve<CommandBus>('commandBus')
    const expectedUpdatedAt = readOptimisticLockExpected(req)
    const commandCtx: CommandRuntimeContext = {
      container,
      auth,
      organizationScope: commandScope,
      selectedOrganizationId: resolvedScope.organizationId,
      organizationIds: commandScope.filterIds,
      tenantId: resolvedScope.tenantId,
      request: req,
    }

    const { result, logEntry } = await commandBus.execute<SaveMcpToolPolicyInput, SaveMcpToolPolicyResult>(
      MCP_TOOL_POLICY_SAVE_COMMAND_ID,
      {
        input: {
          tenantId: resolvedScope.tenantId,
          organizationId: resolvedScope.organizationId,
          resetAll: true,
          expectedUpdatedAt,
        },
        ctx: commandCtx,
      },
    )

    await guard.runAfterSuccess(resourceId)

    return NextResponse.json({
      ok: true as const,
      cleared: result.clearedCount,
      updatedAt: result.updatedAt,
      actionLogId: logEntry?.id ?? null,
      undoToken: logEntry?.undoToken ?? null,
    })
  } catch (error) {
    return handleError(error, 'DELETE')
  }
}
