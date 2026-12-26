import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import {
  createCommandOptimisticLockGuardService,
  enforceCommandOptimisticLockWithGuards,
  enforceRecordGoneIsConflict,
  type EnforceCommandOptimisticLockInput,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { acquireAdvisoryXactLock, withAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isMcpMutationMode, type McpMutationMode, type McpToolPolicyOverridesMap } from '../../lib/mcp-exposure'
import { AiMcpToolPolicy } from '../entities'

export const MCP_TOOL_POLICY_RESOURCE_KIND = 'ai_assistant.mcp_tool_policy'

const defaultOptimisticLock = createCommandOptimisticLockGuardService()

export type McpToolPolicyScope = {
  tenantId: string
  organizationId: string | null
}

export type McpToolPolicyScopeRows = {
  orgOverrides: McpToolPolicyOverridesMap
  tenantOverrides: McpToolPolicyOverridesMap
}

export type McpToolPolicyScopeSnapshot = McpToolPolicyScopeRows & {
  updatedAt: string | null
}

export type McpToolPolicyPatch = Record<string, McpMutationMode | null>

export type McpToolPolicyWriteResult = {
  changed: boolean
  beforeOverrides: McpToolPolicyOverridesMap
  afterOverrides: McpToolPolicyOverridesMap
  updatedAt: string | null
  clearedCount: number
}

export type McpToolPolicyWriteContext = {
  tenantId: string
  organizationId: string | null
  userId?: string | null
  expectedUpdatedAt?: string | null
  /** Optional pre-existing transactional EM (e.g. `ctx.transactionalEm`). */
  txEm?: EntityManager
}

export function buildMcpToolPolicyAdvisoryLockKey(tenantId: string): string {
  return `ai_mcp_tool_policies:${tenantId}`
}

export function buildMcpToolPolicyResourceId(scope: McpToolPolicyScope): string {
  return `${scope.tenantId}:${scope.organizationId ?? 'tenant'}`
}

export function normalizeOverridesMap(
  input: Record<string, McpMutationMode | undefined> | null | undefined,
): McpToolPolicyOverridesMap {
  const result: McpToolPolicyOverridesMap = {}
  if (!input) return result
  for (const key of Object.keys(input).sort((a, b) => a.localeCompare(b))) {
    const val = input[key]
    if (isMcpMutationMode(val)) {
      result[key] = val
    }
  }
  return result
}

export function areOverridesEqual(
  left: McpToolPolicyOverridesMap,
  right: McpToolPolicyOverridesMap,
): boolean {
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  for (const key of leftKeys) {
    if (left[key] !== right[key]) return false
  }
  return true
}

function toTimestampMs(value: Date | string | null | undefined): number {
  if (!value) return -1
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : -1
  const parsed = Date.parse(String(value))
  return Number.isFinite(parsed) ? parsed : -1
}

function splitScopeRows(
  rows: readonly AiMcpToolPolicy[],
  organizationId: string | null,
): McpToolPolicyScopeRows {
  const orgOverrides: McpToolPolicyOverridesMap = {}
  const tenantOverrides: McpToolPolicyOverridesMap = {}
  for (const row of rows) {
    if (row.deletedAt != null) continue
    if (!isMcpMutationMode(row.mutationMode)) continue
    if (row.organizationId == null) {
      tenantOverrides[row.toolName] = row.mutationMode
    } else if (organizationId !== null && row.organizationId === organizationId) {
      orgOverrides[row.toolName] = row.mutationMode
    }
  }
  return {
    orgOverrides: normalizeOverridesMap(orgOverrides),
    tenantOverrides: normalizeOverridesMap(tenantOverrides),
  }
}

export class AiMcpToolPolicyRepository {
  constructor(
    private readonly em: EntityManager,
    private readonly container?: AppContainer,
    private readonly request?: Request,
  ) {}

  private async enforceOptimisticLock(
    scope: McpToolPolicyScope,
    currentWatermark: Date | null,
    expected?: string | null,
  ): Promise<void> {
    const resourceId = buildMcpToolPolicyResourceId(scope)
    if (currentWatermark !== null) {
      const input: EnforceCommandOptimisticLockInput = {
        resourceKind: MCP_TOOL_POLICY_RESOURCE_KIND,
        resourceId,
        current: currentWatermark,
        expected,
        request: this.request,
      }
      if (this.container) {
        await enforceCommandOptimisticLockWithGuards(this.container, input)
      } else {
        await defaultOptimisticLock.enforce(input)
      }
      return
    }
    enforceRecordGoneIsConflict({
      resourceKind: MCP_TOOL_POLICY_RESOURCE_KIND,
      resourceId,
      expected,
      request: this.request,
    })
  }

  /**
   * Loads active overrides for `(tenantId, organizationId)` plus inherited
   * `(tenantId, null)` rows in a single indexed query.
   */
  async loadScopeRows(
    scope: McpToolPolicyScope,
    em: EntityManager = this.em,
  ): Promise<McpToolPolicyScopeRows> {
    if (!scope.tenantId) return { orgOverrides: {}, tenantOverrides: {} }
    const where: FilterQuery<AiMcpToolPolicy> =
      scope.organizationId !== null
        ? {
            tenantId: scope.tenantId,
            $or: [{ organizationId: scope.organizationId }, { organizationId: null }],
            deletedAt: null,
          }
        : {
            tenantId: scope.tenantId,
            organizationId: null,
            deletedAt: null,
          }
    const rows = await findWithDecryption(em, AiMcpToolPolicy, where, undefined, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })
    return splitScopeRows(rows, scope.organizationId)
  }

  /**
   * Loads active overrides for a single tool in `(tenantId, organizationId)` plus
   * `(tenantId, null)` (0–2 rows via indexed lookup). Used by the live mutation
   * execution path (`loadToolPolicyLive`).
   */
  async loadSingleToolScopeRows(
    scope: McpToolPolicyScope & { toolName: string },
    em: EntityManager = this.em,
  ): Promise<McpToolPolicyScopeRows> {
    if (!scope.tenantId || !scope.toolName) return { orgOverrides: {}, tenantOverrides: {} }
    const where: FilterQuery<AiMcpToolPolicy> =
      scope.organizationId !== null
        ? {
            tenantId: scope.tenantId,
            toolName: scope.toolName,
            $or: [{ organizationId: scope.organizationId }, { organizationId: null }],
            deletedAt: null,
          }
        : {
            tenantId: scope.tenantId,
            toolName: scope.toolName,
            organizationId: null,
            deletedAt: null,
          }
    const rows = await findWithDecryption(em, AiMcpToolPolicy, where, undefined, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })
    return splitScopeRows(rows, scope.organizationId)
  }

  /**
   * Computes `MAX(updated_at)` across ALL rows (active and soft-deleted tombstones)
   * visible to the scope — including tenant-wide `(tenant_id, null)` rows when
   * viewing/editing an organization scope so a concurrent tenant-wide change
   * triggers a `409 optimistic_lock_conflict`.
   */
  async getScopeWatermark(
    scope: McpToolPolicyScope,
    em: EntityManager = this.em,
  ): Promise<Date | null> {
    if (!scope.tenantId) return null
    const where: FilterQuery<AiMcpToolPolicy> =
      scope.organizationId !== null
        ? {
            tenantId: scope.tenantId,
            $or: [{ organizationId: scope.organizationId }, { organizationId: null }],
          }
        : {
            tenantId: scope.tenantId,
            organizationId: null,
          }
    const latest = await findWithDecryption(
      em,
      AiMcpToolPolicy,
      where,
      {
        orderBy: { updatedAt: 'DESC' },
        limit: 1,
      },
      {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      },
    )
    const first = latest[0]
    if (!first?.updatedAt) return null
    const date = first.updatedAt instanceof Date ? first.updatedAt : new Date(first.updatedAt)
    return Number.isFinite(date.getTime()) ? date : null
  }

  /**
   * Loads active overrides for the exact target `(tenantId, organizationId)` scope
   * (without merging tenant-wide rows when `organizationId !== null`).
   */
  async loadExactScopeOverrides(
    scope: McpToolPolicyScope,
    em: EntityManager = this.em,
  ): Promise<McpToolPolicyOverridesMap> {
    if (!scope.tenantId) return {}
    const rows = await findWithDecryption(
      em,
      AiMcpToolPolicy,
      {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        deletedAt: null,
      } satisfies FilterQuery<AiMcpToolPolicy>,
      undefined,
      {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      },
    )
    const map: McpToolPolicyOverridesMap = {}
    for (const row of rows) {
      if (row.deletedAt == null && isMcpMutationMode(row.mutationMode)) {
        map[row.toolName] = row.mutationMode
      }
    }
    return normalizeOverridesMap(map)
  }

  /**
   * Loads both active overrides (org + tenant fallback) and the scope watermark
   * from a single consistent database query so a concurrent write or reset
   * cannot split overrides and `updatedAt` across two snapshots.
   */
  async getScopeSnapshot(
    scope: McpToolPolicyScope,
    em: EntityManager = this.em,
  ): Promise<McpToolPolicyScopeSnapshot> {
    if (!scope.tenantId) {
      return { orgOverrides: {}, tenantOverrides: {}, updatedAt: null }
    }
    const where: FilterQuery<AiMcpToolPolicy> =
      scope.organizationId !== null
        ? {
            tenantId: scope.tenantId,
            $or: [{ organizationId: scope.organizationId }, { organizationId: null }],
          }
        : {
            tenantId: scope.tenantId,
            organizationId: null,
          }
    const allRows = await findWithDecryption(em, AiMcpToolPolicy, where, undefined, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })
    const { orgOverrides, tenantOverrides } = splitScopeRows(allRows, scope.organizationId)
    let latestWatermark: Date | null = null
    let latestMs = -1
    for (const row of allRows) {
      if (!row.updatedAt) continue
      const candidate = row.updatedAt instanceof Date ? row.updatedAt : new Date(row.updatedAt)
      const ms = candidate.getTime()
      if (Number.isFinite(ms) && ms > latestMs) {
        latestMs = ms
        latestWatermark = candidate
      }
    }
    return {
      orgOverrides,
      tenantOverrides,
      updatedAt: latestWatermark ? latestWatermark.toISOString() : null,
    }
  }

  private async runLocked<T>(
    tenantId: string,
    txEm: EntityManager | undefined,
    fn: (em: EntityManager) => Promise<T>,
  ): Promise<T> {
    const key = buildMcpToolPolicyAdvisoryLockKey(tenantId)
    if (txEm) {
      await acquireAdvisoryXactLock(txEm, key)
      return fn(txEm)
    }
    return withAdvisoryXactLock(this.em, key, fn)
  }

  private async applyDesiredOverridesLocked(
    txEm: EntityManager,
    ctx: McpToolPolicyWriteContext,
    computeDesired: (beforeOverrides: McpToolPolicyOverridesMap) => McpToolPolicyOverridesMap,
    options: { skipOptimisticLock?: boolean } = {},
  ): Promise<McpToolPolicyWriteResult> {
    const scope: McpToolPolicyScope = {
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
    }

    const currentWatermark = await this.getScopeWatermark(scope, txEm)
    if (!options.skipOptimisticLock) {
      await this.enforceOptimisticLock(scope, currentWatermark, ctx.expectedUpdatedAt)
    }

    const existingRows = await findWithDecryption(
      txEm,
      AiMcpToolPolicy,
      {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      } satisfies FilterQuery<AiMcpToolPolicy>,
      undefined,
      {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      },
    )

    const activeByTool = new Map<string, AiMcpToolPolicy>()
    const tombstonesByTool = new Map<string, AiMcpToolPolicy>()
    const beforeRaw: McpToolPolicyOverridesMap = {}

    for (const row of existingRows) {
      if (row.deletedAt == null) {
        activeByTool.set(row.toolName, row)
        if (isMcpMutationMode(row.mutationMode)) {
          beforeRaw[row.toolName] = row.mutationMode
        }
      } else {
        const prev = tombstonesByTool.get(row.toolName)
        if (!prev || toTimestampMs(row.updatedAt) > toTimestampMs(prev.updatedAt)) {
          tombstonesByTool.set(row.toolName, row)
        }
      }
    }

    const beforeOverrides = normalizeOverridesMap(beforeRaw)
    const afterOverrides = normalizeOverridesMap(computeDesired(beforeOverrides))

    if (areOverridesEqual(beforeOverrides, afterOverrides)) {
      return {
        changed: false,
        beforeOverrides,
        afterOverrides: beforeOverrides,
        updatedAt: currentWatermark ? currentWatermark.toISOString() : null,
        clearedCount: 0,
      }
    }

    const tenantLatest = await findWithDecryption(
      txEm,
      AiMcpToolPolicy,
      { tenantId: scope.tenantId } satisfies FilterQuery<AiMcpToolPolicy>,
      { orderBy: { updatedAt: 'DESC' }, limit: 1 },
      {
        tenantId: scope.tenantId,
        organizationId: null,
      },
    )
    const tenantMaxMs = toTimestampMs(tenantLatest[0]?.updatedAt)
    const scopeMaxMs = currentWatermark?.getTime() ?? 0
    const nextUpdatedAt = new Date(Math.max(Date.now(), Math.max(scopeMaxMs, tenantMaxMs) + 1))
    let clearedCount = 0

    // Upsert / revive rows present in afterOverrides
    for (const [toolName, mode] of Object.entries(afterOverrides)) {
      const active = activeByTool.get(toolName)
      if (active) {
        if (active.mutationMode !== mode) {
          active.mutationMode = mode
          active.updatedByUserId = ctx.userId ?? null
          active.updatedAt = nextUpdatedAt
          txEm.persist(active)
        }
        continue
      }

      const tombstone = tombstonesByTool.get(toolName)
      if (tombstone) {
        tombstone.mutationMode = mode
        tombstone.deletedAt = null
        tombstone.updatedByUserId = ctx.userId ?? null
        tombstone.updatedAt = nextUpdatedAt
        txEm.persist(tombstone)
        continue
      }

      const created = txEm.create(AiMcpToolPolicy, {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        toolName,
        mutationMode: mode,
        updatedByUserId: ctx.userId ?? null,
        createdAt: nextUpdatedAt,
        updatedAt: nextUpdatedAt,
        deletedAt: null,
      })
      txEm.persist(created)
    }

    // Soft-delete active rows removed in afterOverrides
    for (const [toolName, active] of activeByTool.entries()) {
      if (Object.prototype.hasOwnProperty.call(afterOverrides, toolName)) continue
      active.deletedAt = nextUpdatedAt
      active.updatedByUserId = ctx.userId ?? null
      active.updatedAt = nextUpdatedAt
      txEm.persist(active)
      clearedCount += 1
    }

    await txEm.flush()

    return {
      changed: true,
      beforeOverrides,
      afterOverrides,
      updatedAt: nextUpdatedAt.toISOString(),
      clearedCount,
    }
  }

  /**
   * Merge-patch updates for `(tenantId, organizationId)`: only keys present in `patch`
   * are upserted (`McpMutationMode`) or soft-deleted (`null`); omitted tools stay intact.
   */
  async applyPatch(
    patch: McpToolPolicyPatch,
    ctx: McpToolPolicyWriteContext,
  ): Promise<McpToolPolicyWriteResult> {
    if (!ctx.tenantId) {
      throw new Error('AiMcpToolPolicyRepository.applyPatch requires tenantId')
    }
    return this.runLocked(ctx.tenantId, ctx.txEm, (txEm) =>
      this.applyDesiredOverridesLocked(txEm, ctx, (before) => {
        const next: McpToolPolicyOverridesMap = { ...before }
        for (const [toolName, mode] of Object.entries(patch)) {
          if (mode === null) {
            delete next[toolName]
          } else if (isMcpMutationMode(mode)) {
            next[toolName] = mode
          }
        }
        return next
      }),
    )
  }

  /**
   * Replaces the exact active override set for `(tenantId, organizationId)`.
   * Used by `DELETE /api/ai_assistant/mcp-policies` (`{}` = resetAll) and
   * Command Bus `undo` / `redo` replay.
   */
  async replaceScopeOverrides(
    targetOverrides: McpToolPolicyOverridesMap,
    ctx: McpToolPolicyWriteContext,
    options: { skipOptimisticLock?: boolean } = {},
  ): Promise<McpToolPolicyWriteResult> {
    if (!ctx.tenantId) {
      throw new Error('AiMcpToolPolicyRepository.replaceScopeOverrides requires tenantId')
    }
    return this.runLocked(ctx.tenantId, ctx.txEm, (txEm) =>
      this.applyDesiredOverridesLocked(txEm, ctx, () => normalizeOverridesMap(targetOverrides), options),
    )
  }
}

export default AiMcpToolPolicyRepository
