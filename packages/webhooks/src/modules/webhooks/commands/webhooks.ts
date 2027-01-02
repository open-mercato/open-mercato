import { LockMode, type EntityManager } from '@mikro-orm/postgresql'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { assertFound, badRequest } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import type { CrudEventsConfig } from '@open-mercato/shared/lib/crud/types'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { generateWebhookSecret } from '@open-mercato/shared/lib/webhooks'
import {
  canRevealWebhookCredentialHeaders,
  findScopedWebhook,
  translateWebhookCustomHeadersRejection,
} from '../api/helpers'
import { WebhookEntity } from '../data/entities'
import {
  webhookCreateSchema,
  webhookUpdateSchema,
  type WebhookCreateInput,
  type WebhookUpdateInput,
} from '../data/validators'
import { applyWebhookActiveState } from '../lib/activation'
import {
  buildWebhookAuditSnapshot,
  listChangedProtectedFields,
  readWebhookProtectedState,
  type WebhookAuditSnapshot,
  type WebhookProtectedField,
} from '../lib/audit-snapshot'
import { planWebhookCustomHeadersUpdate } from '../lib/custom-headers'

export const WEBHOOK_AUDIT_RESOURCE_KIND = 'webhooks.endpoint'

export type WebhookUpdateCommandInput = WebhookUpdateInput & { id: string }
export type WebhookDeleteCommandInput = { id: string }

export type WebhookCreateCommandResult = {
  id: string
  webhook: WebhookEntity
  secret: string
  canRevealCredentials: boolean
  after: WebhookAuditSnapshot
}

export type WebhookUpdateCommandResult = {
  id: string
  webhook: WebhookEntity
  canRevealCredentials: boolean
  before: WebhookAuditSnapshot
  after: WebhookAuditSnapshot
  changedProtectedFields: WebhookProtectedField[]
}

export type WebhookDeleteCommandResult = {
  id: string
  tenantId: string
  organizationId: string
  before: WebhookAuditSnapshot
}

const webhookCrudEvents: CrudEventsConfig<{ id: string }> = {
  module: 'webhooks',
  entity: 'webhook',
  persistent: true,
  buildPayload: ({ identifiers, syncOrigin }) => ({
    ...identifiers,
    webhookId: identifiers.id,
    ...(syncOrigin ? { syncOrigin } : {}),
  }),
}

function resolveEntityManager(ctx: CommandRuntimeContext): EntityManager {
  return (ctx.transactionalEm ?? ctx.container.resolve('em')) as EntityManager
}

async function requireTenantId(ctx: CommandRuntimeContext): Promise<string> {
  const tenantId = ctx.auth?.tenantId ?? ctx.tenantId
  if (tenantId) return tenantId
  const { translate } = await resolveTranslations()
  throw badRequest(translate('webhooks.errors.tenantRequired', 'Tenant context required'))
}

async function lockWebhookForWrite(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  webhookId: string,
): Promise<WebhookEntity> {
  const tenantId = await requireTenantId(ctx)
  const { translate } = await resolveTranslations()
  const webhook = assertFound(
    await findScopedWebhook(
      em,
      {
        tenantId,
        organizationId: ctx.selectedOrganizationId,
        allowedOrganizationIds: ctx.organizationIds,
      },
      webhookId,
      { lockMode: LockMode.PESSIMISTIC_WRITE },
    ),
    translate('webhooks.errors.notFound', 'Webhook not found'),
  )
  await enforceCommandOptimisticLockWithGuards(ctx.container, {
    resourceKind: WEBHOOK_AUDIT_RESOURCE_KIND,
    resourceId: webhook.id,
    current: webhook.updatedAt ?? null,
    request: ctx.request ?? null,
  })
  return webhook
}

async function emitWebhookSideEffects(
  ctx: CommandRuntimeContext,
  action: 'created' | 'updated' | 'deleted',
  webhook: WebhookEntity,
): Promise<void> {
  await emitCrudSideEffects({
    dataEngine: ctx.container.resolve('dataEngine') as DataEngine,
    action,
    // Pending side effects are kept for recovery, so they carry the id and no decrypted field.
    entity: { id: webhook.id },
    identifiers: { id: webhook.id, tenantId: webhook.tenantId, organizationId: webhook.organizationId },
    syncOrigin: ctx.syncOrigin,
    events: webhookCrudEvents,
  })
}

export const createWebhookCommand: CommandHandler<WebhookCreateInput, WebhookCreateCommandResult> = {
  id: 'webhooks.webhooks.create',
  isUndoable: false,
  atomicWrite: true,
  async execute(rawInput, ctx) {
    const input = webhookCreateSchema.parse(rawInput)
    const tenantId = await requireTenantId(ctx)
    const organizationId = ctx.selectedOrganizationId ?? ctx.auth?.orgId
    if (!organizationId) {
      const { translate } = await resolveTranslations()
      throw badRequest(translate('webhooks.errors.orgRequired', 'Organization context required'))
    }
    const canRevealCredentials = await canRevealWebhookCredentialHeaders(
      ctx.container,
      ctx.auth ?? undefined,
      { tenantId, organizationId },
    )
    const em = resolveEntityManager(ctx)
    const secret = generateWebhookSecret()
    const webhook = em.create(WebhookEntity, {
      name: input.name,
      description: input.description ?? null,
      url: input.url,
      secret,
      subscribedEvents: input.subscribedEvents,
      httpMethod: input.httpMethod,
      customHeaders: input.customHeaders ?? null,
      isActive: true,
      deliveryStrategy: input.deliveryStrategy,
      strategyConfig: input.strategyConfig ?? null,
      maxRetries: input.maxRetries,
      timeoutMs: input.timeoutMs,
      rateLimitPerMinute: input.rateLimitPerMinute,
      consecutiveFailures: 0,
      autoDisableThreshold: input.autoDisableThreshold,
      integrationId: input.integrationId ?? null,
      organizationId,
      tenantId,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    const snapshot = buildWebhookAuditSnapshot(webhook)
    em.persist(webhook)
    await em.flush()
    await emitWebhookSideEffects(ctx, 'created', webhook)
    return { id: webhook.id, webhook, secret, canRevealCredentials, after: { ...snapshot, id: webhook.id } }
  },
  toRecoveryResult: ({ webhook: _webhook, secret: _secret, ...stored }) => stored,
  buildLog: async ({ result }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('webhooks.audit.create', 'Create webhook'),
      resourceKind: WEBHOOK_AUDIT_RESOURCE_KIND,
      resourceId: result.id,
      tenantId: result.after.tenantId,
      organizationId: result.after.organizationId,
      snapshotAfter: result.after,
    }
  },
}

export const updateWebhookCommand: CommandHandler<WebhookUpdateCommandInput, WebhookUpdateCommandResult> = {
  id: 'webhooks.webhooks.update',
  isUndoable: false,
  atomicWrite: true,
  async execute(rawInput, ctx) {
    const { id, ...changes } = rawInput
    const input = webhookUpdateSchema.parse(changes)
    const em = resolveEntityManager(ctx)
    const webhook = await lockWebhookForWrite(em, ctx, id)
    const canRevealCredentials = await canRevealWebhookCredentialHeaders(ctx.container, ctx.auth ?? undefined, webhook)
    const headersUpdate = planWebhookCustomHeadersUpdate({
      current: webhook,
      next: input,
      canRevealCredentials,
    })
    if (!headersUpdate.ok) throw badRequest(await translateWebhookCustomHeadersRejection(headersUpdate))

    const before = buildWebhookAuditSnapshot(webhook)
    const protectedBefore = readWebhookProtectedState(webhook)

    if (input.name !== undefined) webhook.name = input.name
    if (input.description !== undefined) webhook.description = input.description
    if (input.url !== undefined) webhook.url = input.url
    if (input.subscribedEvents !== undefined) webhook.subscribedEvents = input.subscribedEvents
    if (input.httpMethod !== undefined) webhook.httpMethod = input.httpMethod
    if (headersUpdate.customHeaders !== undefined) webhook.customHeaders = headersUpdate.customHeaders
    if (input.deliveryStrategy !== undefined) webhook.deliveryStrategy = input.deliveryStrategy
    if (input.strategyConfig !== undefined) webhook.strategyConfig = input.strategyConfig
    if (input.maxRetries !== undefined) webhook.maxRetries = input.maxRetries
    if (input.timeoutMs !== undefined) webhook.timeoutMs = input.timeoutMs
    if (input.rateLimitPerMinute !== undefined) webhook.rateLimitPerMinute = input.rateLimitPerMinute
    if (input.autoDisableThreshold !== undefined) webhook.autoDisableThreshold = input.autoDisableThreshold
    if (input.integrationId !== undefined) webhook.integrationId = input.integrationId
    if (input.isActive !== undefined) applyWebhookActiveState(webhook, input.isActive)

    const after = buildWebhookAuditSnapshot(webhook)
    const changedProtectedFields = listChangedProtectedFields(protectedBefore, readWebhookProtectedState(webhook))
    await em.flush()
    await emitWebhookSideEffects(ctx, 'updated', webhook)
    return { id: webhook.id, webhook, canRevealCredentials, before, after, changedProtectedFields }
  },
  toRecoveryResult: ({ webhook: _webhook, ...stored }) => stored,
  buildLog: async ({ result }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('webhooks.audit.update', 'Update webhook'),
      resourceKind: WEBHOOK_AUDIT_RESOURCE_KIND,
      resourceId: result.id,
      tenantId: result.after.tenantId,
      organizationId: result.after.organizationId,
      snapshotBefore: result.before,
      snapshotAfter: result.after,
      ...(result.changedProtectedFields.length
        ? { context: { changedProtectedFields: result.changedProtectedFields } }
        : {}),
    }
  },
}

export const deleteWebhookCommand: CommandHandler<WebhookDeleteCommandInput, WebhookDeleteCommandResult> = {
  id: 'webhooks.webhooks.delete',
  isUndoable: false,
  atomicWrite: true,
  async execute(input, ctx) {
    const em = resolveEntityManager(ctx)
    const webhook = await lockWebhookForWrite(em, ctx, input.id)
    const before = buildWebhookAuditSnapshot(webhook)
    webhook.deletedAt = new Date()
    await em.flush()
    await emitWebhookSideEffects(ctx, 'deleted', webhook)
    return { id: webhook.id, tenantId: webhook.tenantId, organizationId: webhook.organizationId, before }
  },
  buildLog: async ({ result }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('webhooks.audit.delete', 'Delete webhook'),
      resourceKind: WEBHOOK_AUDIT_RESOURCE_KIND,
      resourceId: result.id,
      tenantId: result.tenantId,
      organizationId: result.organizationId,
      snapshotBefore: result.before,
    }
  },
}

registerCommand(createWebhookCommand)
registerCommand(updateWebhookCommand)
registerCommand(deleteWebhookCommand)
