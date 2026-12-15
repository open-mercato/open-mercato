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
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import type { TenantAutoApprovalPolicy } from '../lib/disposition/autoApprovalPolicy'
import {
  AUTO_APPROVAL_CONFIG_MODULE,
  AUTO_APPROVAL_CONFIG_NAME,
  tenantAutoApprovalPolicySchema,
} from '../lib/disposition/tenantAutoApprovalPolicy'
import { loadInvokerAcl } from '../lib/access/agentInvokeAccess'
import { invokerFromAuth } from '../lib/access/invokeDenial'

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
 * what may happen to the tenant's data without a person in the loop, so it
 * needs `agents.manage`. Fails closed on any ACL failure.
 */
export async function hasAutoApprovalWriteAccess(
  container: AwilixContainer,
  auth: CommandRuntimeContext['auth'],
  scope: { tenantId: string | null; organizationId: string | null },
): Promise<boolean> {
  if (!auth) return false
  try {
    const acl = await loadInvokerAcl(container, invokerFromAuth(auth), scope)
    return authorizeFeatures(AUTO_APPROVAL_WRITE_FEATURES, {
      grantedFeatures: acl.features,
      unrestricted: acl.isSuperAdmin,
    })
  } catch {
    return false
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
    const allowed = await hasAutoApprovalWriteAccess(ctx.container, ctx.auth, {
      tenantId: payload.tenantId,
      organizationId: ctx.auth?.orgId ?? ctx.selectedOrganizationId ?? null,
    })
    if (!allowed) {
      throw new CrudHttpError(403, { error: '[internal] missing auto-approval write features' })
    }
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
