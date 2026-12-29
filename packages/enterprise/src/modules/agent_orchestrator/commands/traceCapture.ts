import type { AwilixContainer } from 'awilix'
import { z } from 'zod'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { traceCapturePolicySchema, type TraceCapturePolicy } from '../data/validators'
import { hasTenantWideFeatures } from '../lib/access/tenantWideAuthority'
import {
  attachTenantConfigBeforeSnapshot,
  readTenantConfigBeforeSnapshot,
  readTenantConfigRow,
  undoTenantConfigAtomically,
  writeTenantConfigAtomically,
} from '../lib/settings/tenantConfigStore'
import {
  TRACE_CAPTURE_CONFIG_MODULE,
  TRACE_CAPTURE_CONFIG_NAME,
} from '../lib/trace/capturePolicy'

export const UPDATE_TRACE_CAPTURE_POLICY_COMMAND_ID = 'agent_orchestrator.traceCapturePolicy.update'
export const TRACE_CAPTURE_POLICY_RESOURCE_KIND = 'agent_orchestrator.trace_capture_policy'
export const TRACE_CAPTURE_WRITE_FEATURES = [
  'agent_orchestrator.agents.manage',
  'agent_orchestrator.trace.view_content',
] as const

const updateTraceCapturePolicySchema = z.object({
  tenantId: z.string().uuid(),
  policy: traceCapturePolicySchema,
})

export type UpdateTraceCapturePolicyCommandInput = z.input<typeof updateTraceCapturePolicySchema>

export type UpdateTraceCapturePolicyCommandResult = {
  policy: TraceCapturePolicy
  source: 'tenant'
  updatedAt: string | null
}

type TraceCapturePolicyUndoPayload = {
  tenantId: string
  before: unknown
  after: TraceCapturePolicy | null
  afterUpdatedAt?: string | null
}

/**
 * Whether the actor may change the tenant's trace capture policy: it decides
 * whether prompts and responses are retained for every organization of the
 * tenant, so it needs both `agents.manage` and `trace.view_content` across the
 * whole tenant, not only in the selected organization. Fails closed.
 */
export async function hasTraceCaptureWriteAccess(
  container: AwilixContainer,
  auth: CommandRuntimeContext['auth'],
  tenantId: string | null,
): Promise<boolean> {
  return hasTenantWideFeatures(container, auth, tenantId, TRACE_CAPTURE_WRITE_FEATURES)
}

async function assertTraceCaptureWriteAccess(ctx: CommandRuntimeContext, tenantId: string): Promise<void> {
  if (!(await hasTraceCaptureWriteAccess(ctx.container, ctx.auth, tenantId))) {
    throw new CrudHttpError(403, { error: '[internal] trace capture policy needs tenant-wide write features' })
  }
}

function assertTenantMatchesActor(ctx: CommandRuntimeContext, tenantId: string): void {
  const actorTenantId = ctx.auth?.tenantId ?? null
  if (actorTenantId !== null && actorTenantId !== tenantId) {
    throw new CrudHttpError(403, { error: '[internal] trace capture policy belongs to another tenant' })
  }
}

/**
 * Saves the tenant's trace capture policy. Undoable: the log carries the
 * tenant row's previous value, so widening capture to `full` is both audited
 * and reversible; undoing the first save clears the row back to the
 * deployment default.
 */
export const updateTraceCapturePolicyCommand: CommandHandler<
  UpdateTraceCapturePolicyCommandInput,
  UpdateTraceCapturePolicyCommandResult
> = {
  id: UPDATE_TRACE_CAPTURE_POLICY_COMMAND_ID,
  isUndoable: true,
  replayAuthorization: {
    features: ['agent_orchestrator.agents.manage', 'agent_orchestrator.trace.view_content'],
    tenantWide: true,
    canReplay: async ({ ctx, logEntry }) => {
      const payload = extractUndoPayload<TraceCapturePolicyUndoPayload>(logEntry)
      const tenantId = payload?.tenantId ?? logEntry.tenantId ?? null
      if (!tenantId) return false
      const actorTenantId = ctx.auth?.tenantId ?? null
      if (actorTenantId !== null && actorTenantId !== tenantId) return false
      return hasTraceCaptureWriteAccess(ctx.container, ctx.auth, tenantId)
    },
  },
  async prepare(rawInput, ctx) {
    const input = updateTraceCapturePolicySchema.parse(rawInput)
    const record = await readTenantConfigRow(ctx.container, {
      moduleId: TRACE_CAPTURE_CONFIG_MODULE,
      name: TRACE_CAPTURE_CONFIG_NAME,
      tenantId: input.tenantId,
    })
    return { before: record?.value ?? null }
  },
  async execute(rawInput, ctx) {
    const input = updateTraceCapturePolicySchema.parse(rawInput)
    assertTenantMatchesActor(ctx, input.tenantId)
    await assertTraceCaptureWriteAccess(ctx, input.tenantId)
    const saved = await writeTenantConfigAtomically({
      container: ctx.container,
      moduleId: TRACE_CAPTURE_CONFIG_MODULE,
      name: TRACE_CAPTURE_CONFIG_NAME,
      tenantId: input.tenantId,
      resourceKind: TRACE_CAPTURE_POLICY_RESOURCE_KIND,
      value: input.policy,
      request: ctx.request ?? null,
    })
    return attachTenantConfigBeforeSnapshot(
      { policy: input.policy, source: 'tenant' as const, updatedAt: saved.updatedAt },
      saved.before,
    )
  },
  async buildLog({ input, result, snapshots, ctx }) {
    const parsed = updateTraceCapturePolicySchema.parse(input)
    const { translate } = await resolveTranslations()
    const atomicBefore = readTenantConfigBeforeSnapshot(result)
    const undo: TraceCapturePolicyUndoPayload = {
      tenantId: parsed.tenantId,
      before: atomicBefore.found ? atomicBefore.before : (snapshots.before ?? null),
      after: result.policy,
      afterUpdatedAt: result.updatedAt,
    }
    return {
      actionLabel: translate(
        'agent_orchestrator.audit.traceCapturePolicy.update',
        'Update trace capture policy',
      ),
      resourceKind: TRACE_CAPTURE_POLICY_RESOURCE_KIND,
      resourceId: parsed.tenantId,
      tenantId: parsed.tenantId,
      organizationId: ctx.auth?.orgId ?? null,
      snapshotBefore: undo.before,
      snapshotAfter: undo.after,
      payload: { undo },
    }
  },
  async authorizeReplay({ ctx, logEntry }) {
    const payload = extractUndoPayload<TraceCapturePolicyUndoPayload>(logEntry)
    if (!payload?.tenantId) {
      throw new CrudHttpError(400, { error: '[internal] trace capture policy undo payload is missing' })
    }
    assertTenantMatchesActor(ctx, payload.tenantId)
    await assertTraceCaptureWriteAccess(ctx, payload.tenantId)
  },
  async undo({ ctx, logEntry }) {
    const payload = extractUndoPayload<TraceCapturePolicyUndoPayload>(logEntry)
    if (!payload?.tenantId) return
    assertTenantMatchesActor(ctx, payload.tenantId)
    await undoTenantConfigAtomically({
      container: ctx.container,
      moduleId: TRACE_CAPTURE_CONFIG_MODULE,
      name: TRACE_CAPTURE_CONFIG_NAME,
      tenantId: payload.tenantId,
      resourceKind: TRACE_CAPTURE_POLICY_RESOURCE_KIND,
      before: payload.before ?? null,
      after: payload.after,
      afterUpdatedAt: payload.afterUpdatedAt ?? null,
    })
  },
}

registerCommand(updateTraceCapturePolicyCommand)
