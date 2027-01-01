import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { ElevenLabsAgentBinding } from '../data/entities'
import { bindingIdSchema, provisionToolsSchema, type ProvisionToolsInput } from '../data/validators'
import {
  ELEVENLABS_BINDING_RESOURCE_KIND,
  ELEVENLABS_PROVISIONING_LEASE_MS,
  PROVISIONING_IN_PROGRESS_CODE,
  buildPostCallWebhookPath,
} from '../lib/constants'
import {
  credentialRouteKeyFor,
  readElevenLabsCredentials,
  readRuntimeState,
  saveCredentialField,
  writeRuntimeState,
  type ElevenLabsClientFactory,
  type ElevenLabsCredentialsStore,
} from '../lib/credentials'
import { registerPostCallRouteKeys } from '../lib/postCall/route-key-registry'
import { buildConfigSnapshot, computeDrift, remoteUpdatedAt, type DriftReport } from '../lib/mirror'
import {
  buildDeprovisionPatch,
  executeProvisioning,
  planProvisioning,
  summarizePlan,
  type ProvisioningDiff,
  type WebhookPlan,
} from '../lib/provisioning'
import { loadToolCandidates } from '../lib/tool-candidates'
import { resolvePublicBaseUrl } from '../lib/preset'
import { isElevenLabsApiError, type RemoteAgent } from '../lib/client'
import { bindingCrudEvents } from './bindings'
import {
  buildBindingCommandWhere,
  ensureBindingCommandScope,
  integrationScopeOf,
  resolveAuthorizedCommandTenantId,
  resolveBindingCommandOrganizationId,
} from './scope'

const logger = createLogger('elevenlabs').child({ component: 'provisioning-commands' })

export { ELEVENLABS_PROVISIONING_LEASE_MS, PROVISIONING_IN_PROGRESS_CODE }

async function loadBinding(ctx: CommandRuntimeContext, em: EntityManager, id: string): Promise<ElevenLabsAgentBinding> {
  const record = await findOneWithDecryption(
    em,
    ElevenLabsAgentBinding,
    buildBindingCommandWhere<ElevenLabsAgentBinding>(ctx, { id, deletedAt: null }),
  )
  if (!record) {
    const { translate } = await resolveTranslations()
    throw notFound(translate('elevenlabs.errors.bindingNotFound', 'Binding not found'))
  }
  ensureBindingCommandScope(ctx, record)
  return record
}

/** Rejects a stale client (expected `updatedAt` header) with the shared 409 optimistic-lock conflict. */
async function enforceBindingVersion(ctx: CommandRuntimeContext, record: ElevenLabsAgentBinding): Promise<void> {
  await enforceCommandOptimisticLockWithGuards(ctx.container, {
    resourceKind: ELEVENLABS_BINDING_RESOURCE_KIND,
    resourceId: record.id,
    current: record.updatedAt,
    request: ctx.request ?? null,
  })
}

type ProvisioningClaim = { record: ElevenLabsAgentBinding; claimedAt: Date }

/** Clears the lease only while this run still holds it. */
async function releaseProvisioning(
  em: EntityManager,
  claim: { id: string; tenantId?: string; organizationId?: string; claimedAt: Date },
): Promise<void> {
  try {
    const released = await em.nativeUpdate(
      ElevenLabsAgentBinding,
      {
        id: claim.id,
        ...(claim.tenantId ? { tenantId: claim.tenantId } : {}),
        ...(claim.organizationId ? { organizationId: claim.organizationId } : {}),
        provisioningStartedAt: claim.claimedAt,
      },
      { provisioningStartedAt: null },
    )
    if (released === 0) logger.warn('provisioning lease was taken over before release', { bindingId: claim.id })
  } catch (error) {
    logger.warn('provisioning lease release failed; it expires on its own', {
      bindingId: claim.id,
      err: error instanceof Error ? error.message : String(error),
    })
    getTelemetryRuntime()?.reportError(error, { module: 'elevenlabs', code: 'elevenlabs.provisioning_release_failed' })
  }
}

/**
 * Per-binding fence for remote tool changes: a conditional update takes the lease only when no other
 * run holds it (or its lease expired), so two runs on one binding never interleave their remote writes
 * and mapping. The binding is loaded after the claim, so the version check sees every earlier write.
 */
async function claimProvisioning(ctx: CommandRuntimeContext, em: EntityManager, id: string): Promise<ProvisioningClaim> {
  const claimedAt = new Date()
  const leaseExpiredBefore = new Date(claimedAt.getTime() - ELEVENLABS_PROVISIONING_LEASE_MS)
  const claimed = await em.nativeUpdate(
    ElevenLabsAgentBinding,
    buildBindingCommandWhere<ElevenLabsAgentBinding>(ctx, {
      id,
      deletedAt: null,
      $or: [{ provisioningStartedAt: null }, { provisioningStartedAt: { $lt: leaseExpiredBefore } }],
    }),
    { provisioningStartedAt: claimedAt },
  )
  if (claimed === 0) {
    await loadBinding(ctx, em, id)
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(409, {
      error: translate('elevenlabs.errors.provisioningInProgress', 'Another provisioning run for this binding is in progress. Try again shortly.'),
      code: PROVISIONING_IN_PROGRESS_CODE,
    })
  }
  try {
    const record = await loadBinding(ctx, em, id)
    await enforceBindingVersion(ctx, record)
    return { record, claimedAt }
  } catch (error) {
    await releaseProvisioning(em, {
      id,
      tenantId: resolveAuthorizedCommandTenantId(ctx),
      organizationId: resolveBindingCommandOrganizationId(ctx) ?? undefined,
      claimedAt,
    })
    throw error
  }
}

async function withProvisioningClaim<T>(
  ctx: CommandRuntimeContext,
  id: string,
  run: (em: EntityManager, record: ElevenLabsAgentBinding) => Promise<T>,
): Promise<T> {
  const em = (ctx.container.resolve('em') as EntityManager).fork()
  const claim = await claimProvisioning(ctx, em, id)
  try {
    return await run(em, claim.record)
  } finally {
    await releaseProvisioning(em, {
      id: claim.record.id,
      tenantId: claim.record.tenantId,
      organizationId: claim.record.organizationId,
      claimedAt: claim.claimedAt,
    })
  }
}

function applyRemoteSnapshot(record: ElevenLabsAgentBinding, agent: RemoteAgent): void {
  record.configSnapshot = buildConfigSnapshot(agent)
  record.snapshotVersionId = agent.version_id ?? null
  record.snapshotFetchedAt = new Date()
  record.remoteUpdatedAt = remoteUpdatedAt(agent)
  record.updatedAt = new Date()
}

async function emitUpdated(ctx: CommandRuntimeContext, record: ElevenLabsAgentBinding): Promise<void> {
  await emitCrudSideEffects({
    dataEngine: ctx.container.resolve<DataEngine>('dataEngine'),
    action: 'updated',
    entity: record,
    identifiers: { id: record.id, organizationId: record.organizationId, tenantId: record.tenantId },
    syncOrigin: null,
    events: bindingCrudEvents,
  })
}

function clientFactoryOf(ctx: CommandRuntimeContext): ElevenLabsClientFactory {
  return ctx.container.resolve('elevenLabsClientFactory') as ElevenLabsClientFactory
}

function credentialsStoreOf(ctx: CommandRuntimeContext): ElevenLabsCredentialsStore {
  return ctx.container.resolve('integrationCredentialsService') as ElevenLabsCredentialsStore
}

export type RefreshResult = { bindingId: string; drift: DriftReport }

const refreshSnapshotCommand: CommandHandler<{ id: string }, RefreshResult> = {
  id: 'elevenlabs.binding.refresh_snapshot',
  isUndoable: false,
  async execute(input, ctx) {
    const { id } = bindingIdSchema.parse(input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = await loadBinding(ctx, em, id)
    const client = await clientFactoryOf(ctx)(integrationScopeOf(record))
    const agent = await client.getAgent(record.remoteAgentId, { branchId: record.remoteBranchId ?? null })
    applyRemoteSnapshot(record, agent)
    await em.flush()
    await emitUpdated(ctx, record)
    return { bindingId: record.id, drift: computeDrift(record, agent) }
  },
  buildLog: async ({ result, ctx }) => {
    if (!result) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('elevenlabs.audit.refresh', 'Refresh ElevenLabs agent mirror'),
      resourceKind: ELEVENLABS_BINDING_RESOURCE_KIND,
      resourceId: result.bindingId,
      tenantId: resolveAuthorizedCommandTenantId(ctx) ?? null,
      organizationId: resolveBindingCommandOrganizationId(ctx),
    }
  },
}

export type ProvisionResult = {
  bindingId: string
  dryRun: boolean
  diff: ProvisioningDiff
  provisionedTools: Record<string, string>
  /** Remote tool ids still awaiting deletion (kept on the binding and retried on the next run). */
  failedRemovals: string[]
}

async function resolveWebhookPlan(
  store: ElevenLabsCredentialsStore,
  scope: { tenantId: string; organizationId: string },
  postCallWebhookSecret: string | null,
): Promise<{ plan: WebhookPlan; webhookId: string | null }> {
  const runtime = await readRuntimeState(store, scope)
  if (runtime.postCallWebhookId) return { plan: 'reuse', webhookId: runtime.postCallWebhookId }
  if (postCallWebhookSecret) return { plan: 'manual', webhookId: null }
  return { plan: 'create', webhookId: null }
}

async function prepareProvisioning(ctx: CommandRuntimeContext, record: ElevenLabsAgentBinding) {
  const scope = integrationScopeOf(record)
  const store = credentialsStoreOf(ctx)
  const credentials = await readElevenLabsCredentials(store, scope)
  const client = await clientFactoryOf(ctx)(scope)
  const agent = await client.getAgent(record.remoteAgentId, { branchId: record.remoteBranchId ?? null })
  const publicBaseUrl = resolvePublicBaseUrl()
  const webhook = await resolveWebhookPlan(store, scope, credentials.postCallWebhookSecret)
  const candidates = await loadToolCandidates({
    container: ctx.container,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  })
  const writesEnabled = candidates.some((candidate) => candidate.writeActive)

  const plan = planProvisioning({
    allowedTools: record.allowedTools ?? [],
    candidates,
    provisionedTools: record.provisionedTools ?? {},
    pendingRemovals: record.pendingToolRemovals ?? [],
    agent,
    routeKey: record.routeKey,
    publicBaseUrl,
    toolSecret: credentials.toolSecret,
    webhook: webhook.plan,
    writesEnabled,
  })
  if (webhook.plan === 'create' && !publicBaseUrl && !plan.errors.some((entry) => entry.code === 'public_url_missing')) {
    plan.errors.push({ code: 'public_url_missing' })
  }
  return { scope, store, credentials, client, agent, publicBaseUrl, webhook, plan, diff: summarizePlan(plan) }
}

async function applyProvisioning(ctx: CommandRuntimeContext, em: EntityManager, record: ElevenLabsAgentBinding): Promise<ProvisionResult> {
  const { scope, store, credentials, client, agent, publicBaseUrl, webhook, plan, diff } = await prepareProvisioning(ctx, record)
  if (plan.errors.length > 0) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(400, {
      error: translate('elevenlabs.errors.provisioningBlocked', 'Provisioning is blocked. Resolve the listed problems first.'),
      code: 'provisioning_blocked',
      diff,
    })
  }

  let postCallWebhookId = webhook.webhookId
  if (webhook.plan === 'create' && publicBaseUrl) {
    const routeKey = credentialRouteKeyFor(credentials)
    if (routeKey) {
      await registerPostCallRouteKeys(em, [routeKey], scope)
      const created = await client.createWorkspaceWebhook({
        name: 'Open Mercato post-call',
        webhookUrl: `${publicBaseUrl}${buildPostCallWebhookPath(routeKey)}`,
      })
      await saveCredentialField(store, scope, 'postCallWebhookSecret', created.webhookSecret)
      await writeRuntimeState(store, scope, { postCallWebhookId: created.webhookId, postCallWebhookRouteKey: routeKey })
      postCallWebhookId = created.webhookId
    }
  }

  const outcome = await executeProvisioning({
    client,
    plan,
    agentId: record.remoteAgentId,
    branchId: record.remoteBranchId ?? null,
    agent,
    postCallWebhookId,
  })
  record.provisionedTools = outcome.provisionedTools
  record.pendingToolRemovals = outcome.failedRemovals
  applyRemoteSnapshot(record, outcome.agent)
  await em.flush()
  await emitUpdated(ctx, record)
  return {
    bindingId: record.id,
    dryRun: false,
    diff,
    provisionedTools: outcome.provisionedTools,
    failedRemovals: outcome.failedRemovals,
  }
}

/**
 * Makes the ElevenLabs agent call OM: one webhook tool per allowed tool, auth required, caller
 * overrides off, and the workspace post-call webhook attached. `dryRun` returns the diff only.
 * A real run holds the per-binding provisioning lease; both honour the binding version header.
 * Tool deletions that fail stay on the binding (`pendingToolRemovals`) and are retried next run.
 * Not undoable: it changes a remote system; re-running it is the recovery path.
 */
const provisionToolsCommand: CommandHandler<ProvisionToolsInput, ProvisionResult> = {
  id: 'elevenlabs.binding.provision_tools',
  isUndoable: false,
  async execute(input, ctx) {
    const parsed = provisionToolsSchema.parse(input)
    if (parsed.dryRun) {
      const em = (ctx.container.resolve('em') as EntityManager).fork()
      const record = await loadBinding(ctx, em, parsed.id)
      await enforceBindingVersion(ctx, record)
      const { diff } = await prepareProvisioning(ctx, record)
      return {
        bindingId: record.id,
        dryRun: true,
        diff,
        provisionedTools: record.provisionedTools ?? {},
        failedRemovals: [...(record.pendingToolRemovals ?? [])],
      }
    }
    return withProvisioningClaim(ctx, parsed.id, (em, record) => applyProvisioning(ctx, em, record))
  },
  buildLog: async ({ result, ctx }) => {
    if (!result || result.dryRun) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('elevenlabs.audit.provision', 'Provision tools on ElevenLabs agent'),
      resourceKind: ELEVENLABS_BINDING_RESOURCE_KIND,
      resourceId: result.bindingId,
      tenantId: resolveAuthorizedCommandTenantId(ctx) ?? null,
      organizationId: resolveBindingCommandOrganizationId(ctx),
      snapshotAfter: { provisionedTools: result.provisionedTools, diff: result.diff, failedRemovals: result.failedRemovals },
    }
  },
}

export type DeprovisionResult = { bindingId: string; removedToolIds: string[]; failedRemovals: string[] }

async function removeProvisionedTools(ctx: CommandRuntimeContext, em: EntityManager, record: ElevenLabsAgentBinding): Promise<DeprovisionResult> {
  const scope = integrationScopeOf(record)
  const provisioned = record.provisionedTools ?? {}
  const pending = record.pendingToolRemovals ?? []
  const client = await clientFactoryOf(ctx)(scope)
  const runtime = await readRuntimeState(credentialsStoreOf(ctx), scope)
  let agent: RemoteAgent | null = null
  try {
    agent = await client.getAgent(record.remoteAgentId, { branchId: record.remoteBranchId ?? null })
  } catch (error) {
    if (!isElevenLabsApiError(error) || error.code !== 'not_found') throw error
  }
  if (agent) {
    agent = await client.patchAgent(
      record.remoteAgentId,
      buildDeprovisionPatch({ agent, provisionedTools: provisioned, pendingRemovals: pending, postCallWebhookId: runtime.postCallWebhookId ?? null }),
      { branchId: record.remoteBranchId ?? null },
    )
  }
  const removedToolIds: string[] = []
  const failedRemovals: string[] = []
  for (const remoteToolId of [...new Set([...Object.values(provisioned), ...pending])]) {
    try {
      await client.deleteTool(remoteToolId)
      removedToolIds.push(remoteToolId)
    } catch (error) {
      if (isElevenLabsApiError(error) && error.code === 'not_found') removedToolIds.push(remoteToolId)
      else failedRemovals.push(remoteToolId)
    }
  }
  record.provisionedTools = {}
  record.pendingToolRemovals = failedRemovals
  if (agent) applyRemoteSnapshot(record, agent)
  else record.updatedAt = new Date()
  await em.flush()
  await emitUpdated(ctx, record)
  return { bindingId: record.id, removedToolIds, failedRemovals }
}

/**
 * Detaches every OM tool and the OM post-call webhook from the agent and deletes the OM tools,
 * including deletions left over from earlier runs. Deletions that fail again stay pending.
 * The workspace webhook itself stays: tenants sharing the API key may still use it.
 */
const deprovisionToolsCommand: CommandHandler<{ id: string }, DeprovisionResult> = {
  id: 'elevenlabs.binding.deprovision_tools',
  isUndoable: false,
  async execute(input, ctx) {
    const { id } = bindingIdSchema.parse(input)
    return withProvisioningClaim(ctx, id, (em, record) => removeProvisionedTools(ctx, em, record))
  },
  buildLog: async ({ result, ctx }) => {
    if (!result) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('elevenlabs.audit.deprovision', 'Remove tools from ElevenLabs agent'),
      resourceKind: ELEVENLABS_BINDING_RESOURCE_KIND,
      resourceId: result.bindingId,
      tenantId: resolveAuthorizedCommandTenantId(ctx) ?? null,
      organizationId: resolveBindingCommandOrganizationId(ctx),
      snapshotAfter: { removedToolIds: result.removedToolIds, failedRemovals: result.failedRemovals },
    }
  },
}

registerCommand(refreshSnapshotCommand)
registerCommand(provisionToolsCommand)
registerCommand(deprovisionToolsCommand)

export { refreshSnapshotCommand, provisionToolsCommand, deprovisionToolsCommand }
