import type { AwilixContainer } from 'awilix'
import { z } from 'zod'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  attachTenantConfigBeforeSnapshot,
  readTenantConfigBeforeSnapshot,
  readTenantConfigRow,
  undoTenantConfigAtomically,
  writeTenantConfigAtomically,
} from '../lib/settings/tenantConfigStore'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { TenantAutoApprovalPolicy } from '../lib/disposition/autoApprovalPolicy'
import {
  AUTO_APPROVAL_CONFIG_MODULE,
  AUTO_APPROVAL_CONFIG_NAME,
  tenantAutoApprovalPolicySchema,
} from '../lib/disposition/tenantAutoApprovalPolicy'
import { hasTenantWideFeatures } from '../lib/access/tenantWideAuthority'

export const UPDATE_AUTO_APPROVAL_POLICY_COMMAND_ID = 'agent_orchestrator.autoApprovalPolicy.update'
export const AUTO_APPROVAL_POLICY_RESOURCE_KIND = 'agent_orchestrator.auto_approval_policy'
export const AUTO_APPROVAL_WRITE_FEATURES = ['agent_orchestrator.agents.manage'] as const

const updateAutoApprovalPolicySchema = z.object({
  tenantId: z.string().uuid(),
  policy: tenantAutoApprovalPolicySchema,
})

export type UpdateAutoApprovalPolicyCommandInput = z.input<typeof updateAutoApprovalPolicySchema>

export type UpdateAutoApprovalPolicyCommandResult = {
  policy: TenantAutoApprovalPolicy
  source: 'tenant'
  updatedAt: string | null
}

type AutoApprovalPolicyUndoPayload = {
  tenantId: string
  before: unknown
  after: TenantAutoApprovalPolicy | null
  afterUpdatedAt?: string | null
}

/**
 * Whether the actor may change the tenant's auto-approval policy: it decides
 * what may happen to the tenant's data without a person in the loop, for every
 * organization of the tenant, so it needs `agents.manage` across the whole
 * tenant, not only in the selected organization. Fails closed.
 */
export async function hasAutoApprovalWriteAccess(
  container: AwilixContainer,
  auth: CommandRuntimeContext['auth'],
  tenantId: string | null,
): Promise<boolean> {
  return hasTenantWideFeatures(container, auth, tenantId, AUTO_APPROVAL_WRITE_FEATURES)
}

async function assertAutoApprovalWriteAccess(ctx: CommandRuntimeContext, tenantId: string): Promise<void> {
  if (!(await hasAutoApprovalWriteAccess(ctx.container, ctx.auth, tenantId))) {
    throw new CrudHttpError(403, { error: '[internal] auto-approval policy needs tenant-wide agents.manage' })
  }
}

function assertTenantMatchesActor(ctx: CommandRuntimeContext, tenantId: string): void {
  const actorTenantId = ctx.auth?.tenantId ?? null
  if (actorTenantId !== null && actorTenantId !== tenantId) {
    throw new CrudHttpError(403, { error: '[internal] auto-approval policy belongs to another tenant' })
  }
}

/**
 * Saves the tenant's auto-approval policy. Undoable: the log carries the
 * tenant row's previous value, so raising the unattended risk ceiling is both
 * audited and reversible; undoing the first save clears the row back to the
 * conservative default.
 */
export const updateAutoApprovalPolicyCommand: CommandHandler<
  UpdateAutoApprovalPolicyCommandInput,
  UpdateAutoApprovalPolicyCommandResult
> = {
  id: UPDATE_AUTO_APPROVAL_POLICY_COMMAND_ID,
  isUndoable: true,
  replayAuthorization: {
    features: ['agent_orchestrator.agents.manage'],
    tenantWide: true,
    canReplay: async ({ ctx, logEntry }) => {
      const payload = extractUndoPayload<AutoApprovalPolicyUndoPayload>(logEntry)
      const tenantId = payload?.tenantId ?? logEntry.tenantId ?? null
      if (!tenantId) return false
      const actorTenantId = ctx.auth?.tenantId ?? null
      if (actorTenantId !== null && actorTenantId !== tenantId) return false
      return hasAutoApprovalWriteAccess(ctx.container, ctx.auth, tenantId)
    },
  },
  async prepare(rawInput, ctx) {
    const input = updateAutoApprovalPolicySchema.parse(rawInput)
    const record = await readTenantConfigRow(ctx.container, {
      moduleId: AUTO_APPROVAL_CONFIG_MODULE,
      name: AUTO_APPROVAL_CONFIG_NAME,
      tenantId: input.tenantId,
    })
    return { before: record?.value ?? null }
  },
  async execute(rawInput, ctx) {
    const input = updateAutoApprovalPolicySchema.parse(rawInput)
    assertTenantMatchesActor(ctx, input.tenantId)
    await assertAutoApprovalWriteAccess(ctx, input.tenantId)
    const saved = await writeTenantConfigAtomically({
      container: ctx.container,
      moduleId: AUTO_APPROVAL_CONFIG_MODULE,
      name: AUTO_APPROVAL_CONFIG_NAME,
      tenantId: input.tenantId,
      resourceKind: AUTO_APPROVAL_POLICY_RESOURCE_KIND,
      value: input.policy,
      request: ctx.request ?? null,
    })
    return attachTenantConfigBeforeSnapshot(
      { policy: input.policy, source: 'tenant' as const, updatedAt: saved.updatedAt },
      saved.before,
    )
  },
  async buildLog({ input, result, snapshots, ctx }) {
    const parsed = updateAutoApprovalPolicySchema.parse(input)
    const { translate } = await resolveTranslations()
    const atomicBefore = readTenantConfigBeforeSnapshot(result)
    const undo: AutoApprovalPolicyUndoPayload = {
      tenantId: parsed.tenantId,
      before: atomicBefore.found ? atomicBefore.before : (snapshots.before ?? null),
      after: result.policy,
      afterUpdatedAt: result.updatedAt,
    }
    return {
      actionLabel: translate('agent_orchestrator.audit.autoApprovalPolicy.update', 'Update auto-approval policy'),
      resourceKind: AUTO_APPROVAL_POLICY_RESOURCE_KIND,
      resourceId: parsed.tenantId,
      tenantId: parsed.tenantId,
      organizationId: ctx.auth?.orgId ?? null,
      snapshotBefore: undo.before,
      snapshotAfter: undo.after,
      payload: { undo },
    }
  },
  async authorizeReplay({ ctx, logEntry }) {
    const payload = extractUndoPayload<AutoApprovalPolicyUndoPayload>(logEntry)
    if (!payload?.tenantId) {
      throw new CrudHttpError(400, { error: '[internal] auto-approval policy undo payload is missing' })
    }
    assertTenantMatchesActor(ctx, payload.tenantId)
    await assertAutoApprovalWriteAccess(ctx, payload.tenantId)
  },
  async undo({ ctx, logEntry }) {
    const payload = extractUndoPayload<AutoApprovalPolicyUndoPayload>(logEntry)
    if (!payload?.tenantId) return
    assertTenantMatchesActor(ctx, payload.tenantId)
    await undoTenantConfigAtomically({
      container: ctx.container,
      moduleId: AUTO_APPROVAL_CONFIG_MODULE,
      name: AUTO_APPROVAL_CONFIG_NAME,
      tenantId: payload.tenantId,
      resourceKind: AUTO_APPROVAL_POLICY_RESOURCE_KIND,
      before: payload.before ?? null,
      after: payload.after,
      afterUpdatedAt: payload.afterUpdatedAt ?? null,
    })
  },
}

registerCommand(updateAutoApprovalPolicyCommand)
