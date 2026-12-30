import { lockOverride } from './override-lock'
import {
  createCommandOptimisticLockGuardService,
  enforceCommandOptimisticLockWithGuards,
  enforceRecordGoneIsConflict,
  type EnforceCommandOptimisticLockInput,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { LockMode, type EntityManager, type FilterQuery } from '@mikro-orm/postgresql'
import { llmProviderRegistry } from '../../lib/llm-registry'
import { canonicalProviderId } from '../../lib/model-allowlist'
import { AiAgentRuntimeOverride } from '../entities'
import type { AiAgentLoopStopCondition } from '../../lib/ai-agent-definition'

const runtimeOverrideResource = 'ai_assistant.agent_runtime_override'
const defaultOptimisticLock = createCommandOptimisticLockGuardService()

export interface AiAgentRuntimeOverrideContext {
  tenantId: string
  organizationId?: string | null
  userId?: string | null
  expectedUpdatedAt?: string | null
  validateModelSelection?: (selection: { providerId: string | null; modelId: string | null }) => void
}

export interface AiAgentRuntimeOverrideLoopInput {
  /** Kill switch — when true, runtime forces stepCountIs(1). */
  loopDisabled?: boolean | null
  /** Override loop.maxSteps. */
  loopMaxSteps?: number | null
  /** Override loop.budget.maxToolCalls. */
  loopMaxToolCalls?: number | null
  /** Override loop.budget.maxWallClockMs. */
  loopMaxWallClockMs?: number | null
  /** Override loop.budget.maxTokens. */
  loopMaxTokens?: number | null
  /** Override loop.stopWhen — JSON-safe variants only (stepCount, hasToolCall). */
  loopStopWhenJson?: AiAgentLoopStopCondition[] | null
  /** Override loop.activeTools — must be a subset of agent.allowedTools. */
  loopActiveToolsJson?: string[] | null
}

export interface AiAgentRuntimeOverrideInput extends AiAgentRuntimeOverrideLoopInput {
  /** null means org/tenant-scoped default (no agent pinning). */
  agentId?: string | null
  providerId?: string | null
  modelId?: string | null
  baseURL?: string | null
  allowedOverrideProviders?: string[] | null
  allowedOverrideModelsByProvider?: Record<string, string[]>
  /** Input-moderation override: true = on, false = off, null = inherit. */
  inputModeration?: boolean | null
  /**
   * Optional: the agent's declared allowedTools. When provided, loopActiveToolsJson
   * is validated to be a subset. When omitted, allowlist validation is skipped
   * (write-time defense only; the runtime re-validates at read time).
   */
  agentAllowedTools?: string[]
}

/**
 * Repository for org/tenant-scoped AI runtime overrides (Phase 4a of spec
 * `2026-04-27-ai-agents-provider-model-baseurl-overrides`).
 *
 * All reads MUST filter by `tenant_id` first. `getDefault` resolves with
 * org → tenant fallback when `organizationId` is non-null: preferring
 * org-scoped rows (`organization_id = ctx.organizationId`) over tenant-wide
 * rows (`organization_id IS NULL`), and agent-specific rows over `agent_id IS
 * NULL` within each scope. `getExact`, `upsertDefault`, and `clearDefault`
 * remain strictly exact on `organization_id` so org edits never mutate or
 * delete the tenant-wide row.
 *
 * For model resolution, callers read per-agent rows (`getExact` with
 * `agentId`) separately from default rows (`getDefault` with `agentId: null`)
 * so `model-factory.ts` can place per-agent overrides above `agentDefaultModel`
 * and org/tenant defaults below it. Every query filters `WHERE tenant_id = ?`,
 * so cross-tenant reads are impossible.
 */
export class AiAgentRuntimeOverrideRepository {
  constructor(
    private readonly em: EntityManager,
    private readonly container?: AppContainer,
    private readonly request?: Request,
  ) {}

  private enforceVersion(row: AiAgentRuntimeOverride, expected?: string | null): Promise<void> {
    const input: EnforceCommandOptimisticLockInput = {
      resourceKind: runtimeOverrideResource,
      resourceId: row.id,
      current: row.updatedAt,
      expected,
      request: this.request,
    }
    return this.container
      ? enforceCommandOptimisticLockWithGuards(this.container, input)
      : defaultOptimisticLock.enforce(input)
  }

  /**
   * Returns the most-specific active runtime override for the given context.
   *
   * Resolution precedence (highest to lowest), always scoped to `ctx.tenantId`:
   *   1. `(tenantId, organizationId, agentId)` — org + agent (when both set)
   *   2. `(tenantId, organizationId, null)` — org default (when org set)
   *   3. `(tenantId, null, agentId)` — tenant-wide + agent (when agent set)
   *   4. `(tenantId, null, null)` — tenant-wide default
   *
   * When multiple active rows match, individual axes (`providerId`, `modelId`,
   * `baseUrl`, `inputModeration`, and persisted `loop*` columns) inherit from
   * lower-precedence rows onto a detached copy without mutating managed ORM
   * entities, while never mixing `modelId`/`baseUrl` from a row pinned to a
   * different `providerId`. Returns null when none exists.
   *
   * Never returns a row with `deleted_at IS NOT NULL`.
   */
  async getDefault(ctx: {
    tenantId: string
    organizationId?: string | null
    agentId?: string | null
  }): Promise<AiAgentRuntimeOverride | null> {
    if (!ctx?.tenantId) return null

    const orgFilter = ctx.organizationId ?? null
    const agentFilter = ctx.agentId ?? null

    const findScopeRows = async (organizationId: string | null): Promise<AiAgentRuntimeOverride[]> => {
      const found: AiAgentRuntimeOverride[] = []
      if (agentFilter) {
        const agentRow = await this.em.findOne(AiAgentRuntimeOverride, {
          tenantId: ctx.tenantId,
          organizationId,
          agentId: agentFilter,
          deletedAt: null,
        } satisfies FilterQuery<AiAgentRuntimeOverride>)
        if (agentRow) found.push(agentRow)
      }
      const defaultRow = await this.em.findOne(AiAgentRuntimeOverride, {
        tenantId: ctx.tenantId,
        organizationId,
        agentId: null,
        deletedAt: null,
      } satisfies FilterQuery<AiAgentRuntimeOverride>)
      if (defaultRow) found.push(defaultRow)
      return found
    }

    const candidates: AiAgentRuntimeOverride[] = await findScopeRows(orgFilter)

    // When scoped to an organization, fall back to tenant-wide (organizationId: null)
    // rows if no org-scoped row exists or if any inheritable axis remains unset.
    if (orgFilter !== null) {
      const hasAllInheritableAxes =
        candidates.some((row) => row.providerId != null) &&
        candidates.some((row) => row.modelId != null) &&
        candidates.some((row) => row.baseUrl != null) &&
        candidates.some((row) => row.inputModeration != null) &&
        candidates.some((row) => row.loopDisabled != null) &&
        candidates.some((row) => row.loopMaxSteps != null) &&
        candidates.some((row) => row.loopMaxToolCalls != null) &&
        candidates.some((row) => row.loopMaxWallClockMs != null) &&
        candidates.some((row) => row.loopMaxTokens != null) &&
        candidates.some((row) => row.loopStopWhenJson != null) &&
        candidates.some((row) => row.loopActiveToolsJson != null)
      if (!hasAllInheritableAxes) {
        const tenantFallbackRows = await findScopeRows(null)
        candidates.push(...tenantFallbackRows)
      }
    }

    if (candidates.length === 0) return null
    if (candidates.length === 1) return candidates[0]

    const primary = candidates[0]
    const resolvedProviderId = candidates.find((row) => row.providerId != null)?.providerId ?? null
    const compatibleRows = candidates.filter(
      (row) =>
        resolvedProviderId === null ||
        row.providerId == null ||
        row.providerId.toLowerCase() === resolvedProviderId.toLowerCase(),
    )
    const resolvedModelId = compatibleRows.find((row) => row.modelId != null)?.modelId ?? null
    const resolvedBaseUrl = compatibleRows.find((row) => row.baseUrl != null)?.baseUrl ?? null

    // Keep managed rows untouched when inheriting individual defaults.
    return Object.assign(new AiAgentRuntimeOverride(), primary, {
      providerId: resolvedProviderId,
      modelId: resolvedModelId,
      baseUrl: resolvedBaseUrl,
      inputModeration: candidates.find((row) => row.inputModeration != null)?.inputModeration ?? null,
      loopDisabled: candidates.find((row) => row.loopDisabled != null)?.loopDisabled ?? null,
      loopMaxSteps: candidates.find((row) => row.loopMaxSteps != null)?.loopMaxSteps ?? null,
      loopMaxToolCalls: candidates.find((row) => row.loopMaxToolCalls != null)?.loopMaxToolCalls ?? null,
      loopMaxWallClockMs: candidates.find((row) => row.loopMaxWallClockMs != null)?.loopMaxWallClockMs ?? null,
      loopMaxTokens: candidates.find((row) => row.loopMaxTokens != null)?.loopMaxTokens ?? null,
      loopStopWhenJson: candidates.find((row) => row.loopStopWhenJson != null)?.loopStopWhenJson ?? null,
      loopActiveToolsJson: candidates.find((row) => row.loopActiveToolsJson != null)?.loopActiveToolsJson ?? null,
    })
  }

  async listForAgents(ctx: { tenantId: string; organizationId: string | null }, agentIds: string[]) {
    if (!ctx.tenantId || !agentIds.length) return new Map<string, AiAgentRuntimeOverride>()
    const rows = await this.em.find(AiAgentRuntimeOverride, {
      tenantId: ctx.tenantId, organizationId: ctx.organizationId, agentId: { $in: agentIds }, deletedAt: null,
    })
    return new Map(rows.map(row => [row.agentId, row]))
  }

  async getExact(ctx: {
    tenantId: string
    organizationId?: string | null
    agentId?: string | null
  }): Promise<AiAgentRuntimeOverride | null> {
    if (!ctx?.tenantId) return null
    const row = await this.em.findOne(AiAgentRuntimeOverride, {
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId ?? null,
      agentId: ctx.agentId ?? null,
      deletedAt: null,
    } satisfies FilterQuery<AiAgentRuntimeOverride>)
    return row ?? null
  }

  /**
   * Validates and normalizes the loop override fields from an input object.
   * Throws `AiAgentRuntimeOverrideValidationError` with code
   * `invalid_loop_override` for any validation failure.
   *
   * Validation rules (Phase 3 — R5 mitigation):
   * - `loopStopWhenJson`: all items must have kind `stepCount` or `hasToolCall`.
   *   Items with kind `custom` are rejected — they cannot be stored as JSON.
   * - `loopActiveToolsJson`: when `agentAllowedTools` is provided, every entry
   *   must be in that allowlist.
   */
  private validateLoopInput(input: AiAgentRuntimeOverrideInput): void {
    if (input.loopStopWhenJson != null) {
      if (!Array.isArray(input.loopStopWhenJson)) {
        throw new AiAgentRuntimeOverrideValidationError(
          'loopStopWhenJson must be an array of stop condition objects.',
          'invalid_loop_override',
        )
      }
      for (const item of input.loopStopWhenJson) {
        if (!item || typeof item !== 'object' || !('kind' in item)) {
          throw new AiAgentRuntimeOverrideValidationError(
            'loopStopWhenJson items must have a "kind" field.',
            'invalid_loop_override',
          )
        }
        const kind = (item as AiAgentLoopStopCondition).kind
        if (kind === 'custom') {
          throw new AiAgentRuntimeOverrideValidationError(
            'loopStopWhenJson does not support kind "custom" — only "stepCount" and "hasToolCall" are JSON-safe and storable.',
            'invalid_loop_override',
          )
        }
        if (kind !== 'stepCount' && kind !== 'hasToolCall') {
          throw new AiAgentRuntimeOverrideValidationError(
            `loopStopWhenJson contains unknown kind "${String(kind)}". Allowed: "stepCount", "hasToolCall".`,
            'invalid_loop_override',
          )
        }
        if (kind === 'stepCount' && typeof (item as { count?: unknown }).count !== 'number') {
          throw new AiAgentRuntimeOverrideValidationError(
            'loopStopWhenJson stepCount item must have a numeric "count" field.',
            'invalid_loop_override',
          )
        }
        if (kind === 'hasToolCall' && typeof (item as { toolName?: unknown }).toolName !== 'string') {
          throw new AiAgentRuntimeOverrideValidationError(
            'loopStopWhenJson hasToolCall item must have a string "toolName" field.',
            'invalid_loop_override',
          )
        }
      }
    }

    if (input.loopActiveToolsJson != null) {
      if (!Array.isArray(input.loopActiveToolsJson)) {
        throw new AiAgentRuntimeOverrideValidationError(
          'loopActiveToolsJson must be an array of tool name strings.',
          'invalid_loop_override',
        )
      }
      for (const name of input.loopActiveToolsJson) {
        if (typeof name !== 'string' || name.length === 0) {
          throw new AiAgentRuntimeOverrideValidationError(
            'loopActiveToolsJson entries must be non-empty strings.',
            'invalid_loop_override',
          )
        }
      }
      if (input.agentAllowedTools && input.agentAllowedTools.length > 0) {
        const outsideAllowlist = input.loopActiveToolsJson.filter(
          (name) => !input.agentAllowedTools!.includes(name),
        )
        if (outsideAllowlist.length > 0) {
          throw new AiAgentRuntimeOverrideValidationError(
            `loopActiveToolsJson contains tools outside the agent's allowedTools: ${outsideAllowlist.join(', ')}.`,
            'invalid_loop_override',
          )
        }
      }
    }
  }

  /**
   * Inserts or updates the runtime override for the given context.
   *
   * Validates `providerId` against the registry at write time so an admin
   * cannot save a typo (Phase 1.4 contract re-applied per spec §Data Models).
   * An unknown provider id throws a typed error.
   *
   * Also validates loop override fields (R5 mitigation — Phase 3):
   * - `loopStopWhenJson` items must use only JSON-safe kinds.
   * - `loopActiveToolsJson` items must be a subset of `agentAllowedTools`
   *   when that is provided.
   *
   * Settings callers can validate the effective provider and model while the current row is locked.
   */
  async upsertDefault(
    input: AiAgentRuntimeOverrideInput,
    ctx: AiAgentRuntimeOverrideContext,
  ): Promise<AiAgentRuntimeOverride> {
    if (!ctx?.tenantId) {
      throw new Error('AiAgentRuntimeOverrideRepository.upsertDefault requires tenantId')
    }

    const normalizedProviderId = input.providerId
      ? canonicalProviderId(input.providerId, llmProviderRegistry.list().map((p) => p.id))
      : null
    if (input.providerId) {
      const knownProvider = normalizedProviderId ? llmProviderRegistry.get(normalizedProviderId) : null
      if (!knownProvider) {
        throw new AiAgentRuntimeOverrideValidationError(
          `Unknown provider id "${input.providerId}". Registered provider ids: ${llmProviderRegistry.list().map((p) => p.id).join(', ')}.`,
        )
      }
    }

    this.validateLoopInput(input)

    const orgFilter = ctx.organizationId ?? null
    const agentIdFilter = input.agentId ?? null
    const hasProviderId = Object.prototype.hasOwnProperty.call(input, 'providerId')
    const hasModelId = Object.prototype.hasOwnProperty.call(input, 'modelId')
    const hasBaseURL = Object.prototype.hasOwnProperty.call(input, 'baseURL')
    const hasAllowedOverrideProviders = Object.prototype.hasOwnProperty.call(input, 'allowedOverrideProviders')
    const hasAllowedOverrideModels = Object.prototype.hasOwnProperty.call(input, 'allowedOverrideModelsByProvider')

    return this.em.transactional(async (tx) => {
      await lockOverride(tx, runtimeOverrideResource, ctx, agentIdFilter)
      const existing = await findOneWithDecryption(tx, AiAgentRuntimeOverride, {
        tenantId: ctx.tenantId,
        organizationId: orgFilter,
        agentId: agentIdFilter,
        deletedAt: null,
      } satisfies FilterQuery<AiAgentRuntimeOverride>, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, { tenantId: ctx.tenantId, organizationId: orgFilter })

      if (existing) {
        await this.enforceVersion(existing, ctx.expectedUpdatedAt)
      } else {
        enforceRecordGoneIsConflict({
          resourceKind: runtimeOverrideResource,
          resourceId: agentIdFilter ?? 'tenant-default',
          expected: ctx.expectedUpdatedAt,
          request: this.request,
        })
      }
      ctx.validateModelSelection?.({
        providerId: hasProviderId ? normalizedProviderId : existing?.providerId ?? null,
        modelId: hasModelId ? input.modelId ?? null : existing?.modelId ?? null,
      })

      if (existing) {
        if (hasProviderId) existing.providerId = normalizedProviderId
        if (hasModelId) existing.modelId = input.modelId ?? null
        if (hasBaseURL) existing.baseUrl = input.baseURL ?? null
        if (hasAllowedOverrideProviders) {
          existing.allowedOverrideProviders = input.allowedOverrideProviders ?? null
        }
        if (hasAllowedOverrideModels) {
          existing.allowedOverrideModelsByProvider = input.allowedOverrideModelsByProvider ?? {}
        }
        existing.updatedByUserId = ctx.userId ?? null
        existing.updatedAt = new Date(Math.max(Date.now(), existing.updatedAt.getTime() + 1))
        if ('loopDisabled' in input) existing.loopDisabled = input.loopDisabled ?? null
        if ('loopMaxSteps' in input) existing.loopMaxSteps = input.loopMaxSteps ?? null
        if ('loopMaxToolCalls' in input) existing.loopMaxToolCalls = input.loopMaxToolCalls ?? null
        if ('loopMaxWallClockMs' in input) existing.loopMaxWallClockMs = input.loopMaxWallClockMs ?? null
        if ('loopMaxTokens' in input) existing.loopMaxTokens = input.loopMaxTokens ?? null
        if ('loopStopWhenJson' in input) existing.loopStopWhenJson = input.loopStopWhenJson ?? null
        if ('loopActiveToolsJson' in input) existing.loopActiveToolsJson = input.loopActiveToolsJson ?? null
        if ('inputModeration' in input) existing.inputModeration = input.inputModeration ?? null
        await tx.persist(existing).flush()
        return existing
      }

      const row = tx.create(AiAgentRuntimeOverride, {
        tenantId: ctx.tenantId,
        organizationId: orgFilter,
        agentId: agentIdFilter,
        providerId: hasProviderId ? normalizedProviderId : null,
        modelId: hasModelId ? (input.modelId ?? null) : null,
        baseUrl: hasBaseURL ? (input.baseURL ?? null) : null,
        allowedOverrideProviders: hasAllowedOverrideProviders
          ? (input.allowedOverrideProviders ?? null)
          : null,
        allowedOverrideModelsByProvider: hasAllowedOverrideModels
          ? (input.allowedOverrideModelsByProvider ?? {})
          : {},
        updatedByUserId: ctx.userId ?? null,
        loopDisabled: input.loopDisabled ?? null,
        loopMaxSteps: input.loopMaxSteps ?? null,
        loopMaxToolCalls: input.loopMaxToolCalls ?? null,
        loopMaxWallClockMs: input.loopMaxWallClockMs ?? null,
        loopMaxTokens: input.loopMaxTokens ?? null,
        loopStopWhenJson: input.loopStopWhenJson ?? null,
        loopActiveToolsJson: input.loopActiveToolsJson ?? null,
        inputModeration: input.inputModeration ?? null,
      } as unknown as AiAgentRuntimeOverride)
      await tx.persist(row).flush()
      return row
    })
  }

  /**
   * Soft-deletes the active override matching the given context by setting
   * `deleted_at = now()`. Returns true when a row was found and cleared,
   * false when no active row existed.
   */
  async clearDefault(ctx: {
    tenantId: string
    organizationId?: string | null
    agentId?: string | null
    expectedUpdatedAt?: string | null
  }): Promise<boolean> {
    if (!ctx?.tenantId) return false

    const orgFilter = ctx.organizationId ?? null
    const agentIdFilter = ctx.agentId ?? null

    return this.em.transactional(async (tx) => {
      await lockOverride(tx, runtimeOverrideResource, ctx, agentIdFilter)
      const existing = await findOneWithDecryption(tx, AiAgentRuntimeOverride, {
        tenantId: ctx.tenantId,
        organizationId: orgFilter,
        agentId: agentIdFilter,
        deletedAt: null,
      } satisfies FilterQuery<AiAgentRuntimeOverride>, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, { tenantId: ctx.tenantId, organizationId: orgFilter })
      if (!existing) {
        enforceRecordGoneIsConflict({
          resourceKind: runtimeOverrideResource,
          resourceId: agentIdFilter ?? 'tenant-default',
          expected: ctx.expectedUpdatedAt,
          request: this.request,
        })
        return false
      }
      await this.enforceVersion(existing, ctx.expectedUpdatedAt)
      if (
        existing.inputModeration != null ||
        existing.loopDisabled != null ||
        existing.loopMaxSteps != null ||
        existing.loopMaxToolCalls != null ||
        existing.loopMaxWallClockMs != null ||
        existing.loopMaxTokens != null ||
        existing.loopStopWhenJson != null ||
        existing.loopActiveToolsJson != null ||
        existing.allowedOverrideProviders != null ||
        Object.keys(existing.allowedOverrideModelsByProvider ?? {}).length > 0
      ) {
        existing.providerId = null
        existing.modelId = null
        existing.baseUrl = null
        existing.updatedAt = new Date(Math.max(Date.now(), existing.updatedAt.getTime() + 1))
        await tx.persist(existing).flush()
        return true
      }
      existing.deletedAt = new Date()
      await tx.persist(existing).flush()
      return true
    })
  }
}

/**
 * Thrown by `upsertDefault` when validation fails (unknown provider id,
 * invalid loop override JSON).
 */
export class AiAgentRuntimeOverrideValidationError extends Error {
  readonly code: string

  constructor(message: string, code = 'invalid_override') {
    super(message)
    this.name = 'AiAgentRuntimeOverrideValidationError'
    this.code = code
  }
}

export default AiAgentRuntimeOverrideRepository
