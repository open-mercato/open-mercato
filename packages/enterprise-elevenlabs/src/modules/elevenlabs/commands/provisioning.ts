import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { ElevenLabsAgentBinding } from '../data/entities'
import { bindingIdSchema, provisionToolsSchema, type ProvisionToolsInput } from '../data/validators'
import { ELEVENLABS_BINDING_RESOURCE_KIND, buildPostCallWebhookPath } from '../lib/constants'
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
import { areExternalWritesEnabled, loadToolCandidates } from '../lib/tool-candidates'
import { resolvePublicBaseUrl } from '../lib/preset'
import { isElevenLabsApiError, type RemoteAgent } from '../lib/client'
import { bindingCrudEvents } from './bindings'
import { buildBindingCommandWhere, ensureBindingCommandScope, integrationScopeOf } from './scope'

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
      tenantId: ctx.auth?.tenantId ?? null,
      organizationId: ctx.selectedOrganizationId ?? null,
    }
  },
}

export type ProvisionResult = {
  bindingId: string
  dryRun: boolean
  diff: ProvisioningDiff
  provisionedTools: Record<string, string>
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

/**
 * Makes the ElevenLabs agent call OM: one webhook tool per allowed tool, auth required, caller
 * overrides off, and the workspace post-call webhook attached. `dryRun` returns the diff only.
 * Not undoable: it changes a remote system; re-running it is the recovery path.
 */
const provisionToolsCommand: CommandHandler<ProvisionToolsInput, ProvisionResult> = {
  id: 'elevenlabs.binding.provision_tools',
  isUndoable: false,
  async execute(input, ctx) {
    const parsed = provisionToolsSchema.parse(input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = await loadBinding(ctx, em, parsed.id)
    const scope = integrationScopeOf(record)
    const store = credentialsStoreOf(ctx)
    const credentials = await readElevenLabsCredentials(store, scope)
    const client = await clientFactoryOf(ctx)(scope)
    const agent = await client.getAgent(record.remoteAgentId, { branchId: record.remoteBranchId ?? null })
    const publicBaseUrl = resolvePublicBaseUrl()
    const webhook = await resolveWebhookPlan(store, scope, credentials.postCallWebhookSecret)
    const [candidates, writesEnabled] = await Promise.all([loadToolCandidates(), areExternalWritesEnabled()])

    const plan = planProvisioning({
      allowedTools: record.allowedTools ?? [],
      candidates,
      provisionedTools: record.provisionedTools ?? {},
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
    const diff = summarizePlan(plan)
    if (parsed.dryRun) {
      return { bindingId: record.id, dryRun: true, diff, provisionedTools: record.provisionedTools ?? {}, failedRemovals: [] }
    }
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
  },
  buildLog: async ({ result, ctx }) => {
    if (!result || result.dryRun) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('elevenlabs.audit.provision', 'Provision tools on ElevenLabs agent'),
      resourceKind: ELEVENLABS_BINDING_RESOURCE_KIND,
      resourceId: result.bindingId,
      tenantId: ctx.auth?.tenantId ?? null,
      organizationId: ctx.selectedOrganizationId ?? null,
      snapshotAfter: { provisionedTools: result.provisionedTools, diff: result.diff },
    }
  },
}

export type DeprovisionResult = { bindingId: string; removedToolIds: string[]; failedRemovals: string[] }

/**
 * Detaches every OM tool and the OM post-call webhook from the agent and deletes the OM tools.
 * The workspace webhook itself stays: tenants sharing the API key may still use it.
 */
const deprovisionToolsCommand: CommandHandler<{ id: string }, DeprovisionResult> = {
  id: 'elevenlabs.binding.deprovision_tools',
  isUndoable: false,
  async execute(input, ctx) {
    const { id } = bindingIdSchema.parse(input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = await loadBinding(ctx, em, id)
    const scope = integrationScopeOf(record)
    const provisioned = record.provisionedTools ?? {}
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
        buildDeprovisionPatch({ agent, provisionedTools: provisioned, postCallWebhookId: runtime.postCallWebhookId ?? null }),
        { branchId: record.remoteBranchId ?? null },
      )
    }
    const removedToolIds: string[] = []
    const failedRemovals: string[] = []
    for (const remoteToolId of Object.values(provisioned)) {
      try {
        await client.deleteTool(remoteToolId)
        removedToolIds.push(remoteToolId)
      } catch (error) {
        if (isElevenLabsApiError(error) && error.code === 'not_found') removedToolIds.push(remoteToolId)
        else failedRemovals.push(remoteToolId)
      }
    }
    record.provisionedTools = {}
    if (agent) applyRemoteSnapshot(record, agent)
    else record.updatedAt = new Date()
    await em.flush()
    await emitUpdated(ctx, record)
    return { bindingId: record.id, removedToolIds, failedRemovals }
  },
  buildLog: async ({ result, ctx }) => {
    if (!result) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('elevenlabs.audit.deprovision', 'Remove tools from ElevenLabs agent'),
      resourceKind: ELEVENLABS_BINDING_RESOURCE_KIND,
      resourceId: result.bindingId,
      tenantId: ctx.auth?.tenantId ?? null,
      organizationId: ctx.selectedOrganizationId ?? null,
      snapshotAfter: { removedToolIds: result.removedToolIds, failedRemovals: result.failedRemovals },
    }
  },
}

registerCommand(refreshSnapshotCommand)
registerCommand(provisionToolsCommand)
registerCommand(deprovisionToolsCommand)

export { refreshSnapshotCommand, provisionToolsCommand, deprovisionToolsCommand }
