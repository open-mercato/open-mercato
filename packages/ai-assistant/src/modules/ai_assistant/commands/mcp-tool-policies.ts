import type { EntityManager } from '@mikro-orm/postgresql'
import {
  getTransactionLifetime,
  onTransactionLifetimeComplete,
  registerCommand,
  type CommandHandler,
  type CommandReplayAuthorizationArgs,
  type CommandReplayCanReplayCheck,
  type CommandReplayScopeResolver,
  type CommandRuntimeContext,
} from '@open-mercato/shared/lib/commands'
import { resolveOperationLookupScope } from '@open-mercato/shared/lib/commands/operation-recovery'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { conflict, CrudHttpError, forbidden, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { acquireAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  AiMcpToolPolicyRepository,
  MCP_TOOL_POLICY_RESOURCE_KIND,
  areOverridesEqual,
  buildMcpToolPolicyAdvisoryLockKey,
  buildMcpToolPolicyResourceId,
  normalizeOverridesMap,
  type McpToolPolicyPatch,
  type McpToolPolicyScope,
} from '../data/repositories/AiMcpToolPolicyRepository'
import { emitAiAssistantEvent } from '../events'
import {
  isMutationModeWithinCeiling,
  resolveMcpExposureConfig,
  type McpToolPolicyOverridesMap,
} from '../lib/mcp-exposure'
import { invalidateMcpToolPolicyCache } from '../lib/mcp-tool-policies'

const logger = createLogger('ai_assistant').child({ component: 'mcp-tool-policy-command' })

export const MCP_TOOL_POLICY_SAVE_COMMAND_ID = 'ai_assistant.mcp_tool_policy.save'
export const MCP_TOOL_POLICY_MANAGE_FEATURE = 'ai_assistant.mcp_policies.manage'

export type SaveMcpToolPolicyInput = {
  tenantId: string
  organizationId: string | null
  overrides?: McpToolPolicyPatch
  resetAll?: boolean
  expectedUpdatedAt?: string | null
}

export type SaveMcpToolPolicyResult = {
  tenantId: string
  organizationId: string | null
  changed: boolean
  beforeOverrides: McpToolPolicyOverridesMap
  afterOverrides: McpToolPolicyOverridesMap
  updatedAt: string | null
  clearedCount: number
}

export type McpToolPolicyUndoPayload = {
  scope: McpToolPolicyScope
  beforeOverrides: McpToolPolicyOverridesMap
  afterOverrides: McpToolPolicyOverridesMap
  expectedAfterUpdatedAt: string | null
}

type ReplayRbac = {
  userHasAllFeaturesWithEntityManager(
    em: EntityManager,
    userId: string,
    required: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ): Promise<boolean>
  resolveFeatureOrganizationAccess(
    userId: string,
    required: readonly string[],
    scope: { tenantId: string },
  ): Promise<{ unrestricted: boolean }>
  resolveFeatureOrganizationAccessWithEntityManager?: (
    em: EntityManager,
    userId: string,
    required: readonly string[],
    scope: { tenantId: string },
  ) => Promise<{ unrestricted: boolean }>
}

function collectChangedToolNames(
  before: McpToolPolicyOverridesMap,
  after: McpToolPolicyOverridesMap,
): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)])
  const changed: string[] = []
  for (const key of keys) {
    if (before[key] !== after[key]) changed.push(key)
  }
  return changed.sort((a, b) => a.localeCompare(b))
}

function assertOverridesWithinCurrentCeiling(
  overrides: McpToolPolicyOverridesMap,
  translate: (key: string, fallback: string, params?: Record<string, string>) => string,
): void {
  const envConfig = resolveMcpExposureConfig(process.env, {})
  if (envConfig.maxMutationModeInvalid) {
    throw new CrudHttpError(400, {
      error: translate(
        'ai_assistant.mcpPolicies.errors.exceedsEnvCeiling',
        'Requested mutation mode exceeds the server ceiling configured by the deployment environment.',
      ),
      code: 'exceeds_env_ceiling',
    })
  }
  const ceiling = envConfig.maxMutationMode ?? null
  for (const [toolName, mode] of Object.entries(overrides)) {
    if (!isMutationModeWithinCeiling(mode, ceiling)) {
      throw new CrudHttpError(400, {
        error: translate(
          'ai_assistant.mcpPolicies.errors.exceedsEnvCeilingTool',
          'Mode "{mode}" for tool "{tool}" exceeds the server ceiling "{ceiling}".',
          { tool: toolName, mode, ceiling: ceiling ?? 'deny' },
        ),
        code: 'exceeds_env_ceiling',
        toolName,
      })
    }
  }
}

async function schedulePostCommitSideEffects(
  ctx: CommandRuntimeContext,
  em: EntityManager | undefined,
  params: {
    tenantId: string
    organizationId: string | null
    beforeOverrides: McpToolPolicyOverridesMap
    afterOverrides: McpToolPolicyOverridesMap
    updatedAt: string | null
  },
): Promise<void> {
  const runSideEffects = async () => {
    await invalidateMcpToolPolicyCache(ctx.container, {
      tenantId: params.tenantId,
      organizationId: params.organizationId,
    })
    try {
      await emitAiAssistantEvent(
        'ai_assistant.mcp_tool_policy.updated',
        {
          tenantId: params.tenantId,
          organizationId: params.organizationId,
          updatedByUserId: ctx.auth?.sub ?? null,
          updatedAt: params.updatedAt,
          changedTools: collectChangedToolNames(params.beforeOverrides, params.afterOverrides),
        },
        { persistent: false },
      )
    } catch (error) {
      logger.warn('Failed to emit ai_assistant.mcp_tool_policy.updated event', { err: error })
      reportTelemetryError(error, {
        module: 'ai_assistant',
        code: 'ai_assistant.mcp_tool_policy_event_emit_failed',
        attributes: {
          tenantId: params.tenantId,
          organizationId: params.organizationId ?? 'null',
        },
      })
    }
  }

  if (em && getTransactionLifetime(em)) {
    onTransactionLifetimeComplete(em, (outcome) => {
      if (outcome !== 'committed') return
      return runSideEffects()
    })
    return
  }

  await runSideEffects()
}

function readVerifiedReplayPayload(
  logEntry: CommandReplayAuthorizationArgs<unknown>['logEntry'],
  ctx: CommandRuntimeContext,
): McpToolPolicyUndoPayload {
  const payload = extractUndoPayload<McpToolPolicyUndoPayload>(logEntry)
  const scope = payload?.scope
  if (!payload || !scope || typeof scope.tenantId !== 'string' || !scope.tenantId.trim()) {
    throw forbidden()
  }
  const normalizedScopeOrg = scope.organizationId ?? null
  const logOrg = logEntry.organizationId ?? null
  if (scope.tenantId !== logEntry.tenantId) {
    throw forbidden()
  }
  if (ctx.systemActor !== true && ctx.auth?.tenantId !== scope.tenantId) {
    throw forbidden()
  }
  if (normalizedScopeOrg !== logOrg) {
    throw forbidden()
  }
  return {
    scope: {
      tenantId: scope.tenantId,
      organizationId: normalizedScopeOrg,
    },
    beforeOverrides: normalizeOverridesMap(payload.beforeOverrides),
    afterOverrides: normalizeOverridesMap(payload.afterOverrides),
    expectedAfterUpdatedAt: payload.expectedAfterUpdatedAt ?? null,
  }
}

async function authorizeMcpToolPolicyReplay({
  operation,
  ctx,
  logEntry,
}: CommandReplayAuthorizationArgs<unknown>): Promise<void> {
  const { translate } = await resolveTranslations()
  const payload = readVerifiedReplayPayload(logEntry, ctx)
  const { tenantId, organizationId } = payload.scope
  const em = ctx.transactionalEm
  if (!em) {
    throw new Error('[internal] MCP tool policy replay requires a transactional EntityManager')
  }

  ensureTenantScope(ctx, tenantId)

  if (ctx.systemActor !== true) {
    const actorId = ctx.auth?.sub
    if (!actorId) throw forbidden()
    const rbac = ctx.container.resolve('rbacService') as ReplayRbac
    const allowed = await rbac.userHasAllFeaturesWithEntityManager(
      em,
      actorId,
      [MCP_TOOL_POLICY_MANAGE_FEATURE],
      { tenantId, organizationId },
    )
    if (!allowed) throw forbidden()

    if (organizationId === null) {
      const access = typeof rbac.resolveFeatureOrganizationAccessWithEntityManager === 'function'
        ? await rbac.resolveFeatureOrganizationAccessWithEntityManager(
            em,
            actorId,
            [MCP_TOOL_POLICY_MANAGE_FEATURE],
            { tenantId },
          )
        : await rbac.resolveFeatureOrganizationAccess(
            actorId,
            [MCP_TOOL_POLICY_MANAGE_FEATURE],
            { tenantId },
          )
      if (!access?.unrestricted) {
        throw new CrudHttpError(403, {
          error: translate(
            'ai_assistant.mcpPolicies.errors.tenantWideAuthorityRequired',
            'Tenant-wide MCP policy authority is required to replay tenant-wide policy changes.',
          ),
          code: 'tenant_wide_authority_required',
        })
      }
      if (operation === 'redo' && resolveOperationLookupScope(ctx).organizationId !== null) {
        throw new CrudHttpError(403, {
          error: translate(
            'ai_assistant.mcpPolicies.errors.tenantWideScopeRequired',
            'Switch to "All organizations" before redoing a tenant-wide MCP policy change.',
          ),
          code: 'tenant_wide_scope_required',
        })
      }
    }
  }

  const targetOverrides = operation === 'undo' ? payload.beforeOverrides : payload.afterOverrides
  assertOverridesWithinCurrentCeiling(targetOverrides, translate)

  await acquireAdvisoryXactLock(em, buildMcpToolPolicyAdvisoryLockKey(tenantId))
  const repo = new AiMcpToolPolicyRepository(em, ctx.container, ctx.request ?? undefined)
  const currentOverrides = await repo.loadExactScopeOverrides(payload.scope, em)

  if (operation === 'undo') {
    const currentWatermark = await repo.getScopeWatermark(payload.scope, em)
    const currentIso = currentWatermark ? currentWatermark.toISOString() : null
    if (
      currentIso !== payload.expectedAfterUpdatedAt ||
      !areOverridesEqual(currentOverrides, payload.afterOverrides)
    ) {
      throw conflict(
        translate(
          'ai_assistant.mcpPolicies.errors.replayStale',
          'MCP tool policies changed after this action, so it cannot be undone.',
        ),
      )
    }
  } else {
    if (!areOverridesEqual(currentOverrides, payload.beforeOverrides)) {
      throw conflict(
        translate(
          'ai_assistant.mcpPolicies.errors.replayStale',
          'MCP tool policies changed after this action, so it cannot be redone.',
        ),
      )
    }
  }
}

const resolveMcpToolPolicyReplayScope: CommandReplayScopeResolver = ({ logEntry }) => {
  const payload = extractUndoPayload<McpToolPolicyUndoPayload>(logEntry)
  const tenantId = payload?.scope?.tenantId ?? logEntry.tenantId ?? null
  const organizationId = payload?.scope
    ? (payload.scope.organizationId ?? null)
    : (logEntry.organizationId ?? null)
  return {
    tenantId,
    organizationId,
    tenantWide: organizationId === null,
  }
}

const canReplayMcpToolPolicy: CommandReplayCanReplayCheck = async ({ operation, ctx, logEntry }) => {
  try {
    const payload = readVerifiedReplayPayload(logEntry, ctx)
    ensureTenantScope(ctx, payload.scope.tenantId)
    if (
      ctx.systemActor !== true
      && payload.scope.organizationId === null
      && operation === 'redo'
      && resolveOperationLookupScope(ctx).organizationId !== null
    ) {
      return false
    }
    const targetOverrides = operation === 'undo' ? payload.beforeOverrides : payload.afterOverrides
    assertOverridesWithinCurrentCeiling(targetOverrides, (_key, fallback) => fallback)
    return true
  } catch (err) {
    if (isCrudHttpError(err)) return false
    throw err
  }
}

export const saveMcpToolPolicyCommand: CommandHandler<SaveMcpToolPolicyInput, SaveMcpToolPolicyResult> = {
  id: MCP_TOOL_POLICY_SAVE_COMMAND_ID,
  atomicReplay: true,
  replayAuthorization: {
    features: [MCP_TOOL_POLICY_MANAGE_FEATURE],
    resolveScope: resolveMcpToolPolicyReplayScope,
    canReplay: canReplayMcpToolPolicy,
  },
  authorizeReplay: authorizeMcpToolPolicyReplay,

  async execute(input, ctx) {
    ensureTenantScope(ctx, input.tenantId)
    const scope: McpToolPolicyScope = {
      tenantId: input.tenantId,
      organizationId: input.organizationId ?? null,
    }
    if (scope.organizationId !== null) {
      ensureOrganizationScope(ctx, scope.organizationId)
    }
    if (!input.resetAll && input.overrides) {
      const nonNullOverrides: McpToolPolicyOverridesMap = {}
      for (const [toolName, mode] of Object.entries(input.overrides)) {
        if (mode !== null) nonNullOverrides[toolName] = mode
      }
      if (Object.keys(nonNullOverrides).length > 0) {
        const { translate } = await resolveTranslations()
        assertOverridesWithinCurrentCeiling(nonNullOverrides, translate)
      }
    }
    const baseEm = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager)
    const repo = new AiMcpToolPolicyRepository(baseEm, ctx.container, ctx.request ?? undefined)
    const writeCtx = {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      userId: ctx.auth?.sub ?? null,
      expectedUpdatedAt: input.expectedUpdatedAt,
      txEm: ctx.transactionalEm,
    }

    const writeResult = input.resetAll
      ? await repo.replaceScopeOverrides({}, writeCtx)
      : await repo.applyPatch(input.overrides ?? {}, writeCtx)

    if (writeResult.changed) {
      await schedulePostCommitSideEffects(ctx, ctx.transactionalEm, {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        beforeOverrides: writeResult.beforeOverrides,
        afterOverrides: writeResult.afterOverrides,
        updatedAt: writeResult.updatedAt,
      })
    }

    return {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      changed: writeResult.changed,
      beforeOverrides: writeResult.beforeOverrides,
      afterOverrides: writeResult.afterOverrides,
      updatedAt: writeResult.updatedAt,
      clearedCount: writeResult.clearedCount,
    }
  },

  buildLog: async ({ result }) => {
    if (!result || !result.changed) {
      return { skipLog: true }
    }
    const { translate } = await resolveTranslations()
    const scope: McpToolPolicyScope = {
      tenantId: result.tenantId,
      organizationId: result.organizationId,
    }
    return {
      actionLabel: translate('ai_assistant.audit.mcpToolPolicy.save', 'Update MCP tool write policies'),
      resourceKind: MCP_TOOL_POLICY_RESOURCE_KIND,
      resourceId: buildMcpToolPolicyResourceId(scope),
      tenantId: result.tenantId,
      organizationId: result.organizationId,
      snapshotBefore: {
        scope,
        overrides: result.beforeOverrides,
      },
      snapshotAfter: {
        scope,
        overrides: result.afterOverrides,
        updatedAt: result.updatedAt,
      },
      payload: {
        undo: {
          scope,
          beforeOverrides: result.beforeOverrides,
          afterOverrides: result.afterOverrides,
          expectedAfterUpdatedAt: result.updatedAt,
        } satisfies McpToolPolicyUndoPayload,
      },
    }
  },

  async undo({ logEntry, ctx }) {
    const payload = readVerifiedReplayPayload(logEntry, ctx)
    const em = ctx.transactionalEm
    if (!em) {
      throw new Error('[internal] MCP tool policy undo requires a transactional EntityManager')
    }
    const repo = new AiMcpToolPolicyRepository(em, ctx.container, ctx.request ?? undefined)
    const writeResult = await repo.replaceScopeOverrides(
      payload.beforeOverrides,
      {
        tenantId: payload.scope.tenantId,
        organizationId: payload.scope.organizationId,
        userId: ctx.auth?.sub ?? null,
        txEm: em,
      },
      { skipOptimisticLock: true },
    )
    if (writeResult.changed) {
      await schedulePostCommitSideEffects(ctx, em, {
        tenantId: payload.scope.tenantId,
        organizationId: payload.scope.organizationId,
        beforeOverrides: writeResult.beforeOverrides,
        afterOverrides: writeResult.afterOverrides,
        updatedAt: writeResult.updatedAt,
      })
    }
  },

  async redo({ logEntry, ctx }) {
    const payload = readVerifiedReplayPayload(logEntry, ctx)
    const em = ctx.transactionalEm
    if (!em) {
      throw new Error('[internal] MCP tool policy redo requires a transactional EntityManager')
    }
    const repo = new AiMcpToolPolicyRepository(em, ctx.container, ctx.request ?? undefined)
    const writeResult = await repo.replaceScopeOverrides(
      payload.afterOverrides,
      {
        tenantId: payload.scope.tenantId,
        organizationId: payload.scope.organizationId,
        userId: ctx.auth?.sub ?? null,
        txEm: em,
      },
      { skipOptimisticLock: true },
    )
    if (writeResult.changed) {
      await schedulePostCommitSideEffects(ctx, em, {
        tenantId: payload.scope.tenantId,
        organizationId: payload.scope.organizationId,
        beforeOverrides: writeResult.beforeOverrides,
        afterOverrides: writeResult.afterOverrides,
        updatedAt: writeResult.updatedAt,
      })
    }
    return {
      tenantId: payload.scope.tenantId,
      organizationId: payload.scope.organizationId,
      changed: writeResult.changed,
      beforeOverrides: writeResult.beforeOverrides,
      afterOverrides: writeResult.afterOverrides,
      updatedAt: writeResult.updatedAt,
      clearedCount: writeResult.clearedCount,
    }
  },
}

registerCommand(saveMcpToolPolicyCommand)

export default saveMcpToolPolicyCommand
