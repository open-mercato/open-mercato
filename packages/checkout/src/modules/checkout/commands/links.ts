import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { onTransactionLifetimeComplete } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { buildCustomFieldResetMap, loadCustomFieldSnapshot } from '@open-mercato/shared/lib/commands/customFieldSnapshots'
import { setCustomFieldsIfAny } from '@open-mercato/shared/lib/commands/helpers'
import { resolveRedoSnapshot } from '@open-mercato/shared/lib/commands/redo'
import { loadCustomFieldValues } from '@open-mercato/shared/lib/crud/custom-fields'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { PaymentGatewayService } from '@open-mercato/core/modules/payment_gateways/lib/gateway-service'
import { CheckoutLink, CheckoutLinkTemplate, CheckoutTransaction } from '../data/entities'
import { createLinkSchema, withSimpleCheckoutPricingDefault, updateLinkSchema } from '../data/validators'
import { CHECKOUT_ENTITY_IDS } from '../lib/constants'
import { assertFlatRateMatchesLineCurrency, loadLiveCartTemplateLines, splitCartTemplateLinesBody } from '../lib/cartTemplateLines'
import {
  assertAggregateReplayVersion, captureAggregateLines, isAggregateParentWrite, lockCheckoutLinkAggregate,
  readAggregateChildOperations, recordAggregateUndoVersion, redoAggregateChildren,
  resolveLinkCommandEm, saveAggregateLines, touchCheckoutLinkVersion, undoAggregateChildren,
  type CartTemplateChildOperation,
} from './linkCartTemplateAggregate'
import {
  ensureGatewayProviderConfigured,
  type PaymentGatewayDescriptorService,
} from '../lib/gatewayProviderAvailability'
import { ensurePayerFieldsCollected } from '../lib/payerFieldRequirements'
import { emitCheckoutEvent } from '../events'
import {
  deriveConfiguredCurrencies,
  ensureUniqueSlug,
  hashCheckoutPassword,
  isCheckoutLinkPublic,
  parseCheckoutInput,
  pickExplicitParsedOverrides,
  resolveFlatRateShipping,
  resolveLoadedCheckoutCustomFields,
  serializeTemplateOrLink,
  toTemplateOrLinkMutationInput,
  validateDescriptorCurrencies,
} from '../lib/utils'
import { roundCheckoutConfiguredAmountsWithReport, toStoredCheckoutAmounts, type CheckoutRoundedAmount } from '../lib/amountPrecision'
import {
  captureLinkSnapshot,
  createLinkFromSnapshot,
  extractUndoPayload,
  readCommandId,
  resolveCommandScope,
  resolveUndoScope,
  restoreLinkFromSnapshot,
  toCheckoutAuditSnapshot,
  type CheckoutLinkSnapshot,
} from './shared'

const ACTIVE_TRANSACTION_STATUSES = ['pending', 'processing']
const logger = createLogger('checkout').child({ component: 'links' })

async function emitLinkEvent(ctx: CommandRuntimeContext, ...args: Parameters<typeof emitCheckoutEvent>): Promise<void> {
  if (ctx.transactionalEm && ctx.transactionLifetime) {
    onTransactionLifetimeComplete(ctx.transactionalEm, async (outcome) => {
      if (outcome === 'committed') await emitCheckoutEvent(...args)
    })
    return
  }
  await emitCheckoutEvent(...args)
}

type CheckoutLinkUndoPayload = {
  before?: CheckoutLinkSnapshot | null
  after?: CheckoutLinkSnapshot | null
  cartTemplateChildren?: CartTemplateChildOperation[]
}

async function resolveRestoredLinkSlug(
  em: EntityManager,
  snapshot: CheckoutLinkSnapshot,
): Promise<string> {
  return ensureUniqueSlug(
    em,
    {
      tenantId: snapshot.tenantId,
      organizationId: snapshot.organizationId,
    },
    snapshot.slug,
    snapshot.title ?? snapshot.name,
    snapshot.id,
  )
}

const createLinkCommand: CommandHandler<Record<string, unknown>, { id: string; slug: string; roundedAmounts?: CheckoutRoundedAmount[] }> = {
  id: 'checkout.link.create',
  stabilizeReplay: async ({ ctx, logEntry }) => {
    const saved = extractUndoPayload<CheckoutLinkUndoPayload>(logEntry)
    const snapshot = saved?.before ?? saved?.after
    if (snapshot) {
      resolveUndoScope(ctx, snapshot)
      await lockCheckoutLinkAggregate(ctx, snapshot.id)
    }
  },
  atomicWrite: true,
  atomicReplay: true,
  replayAuthorization: {
    selfUndoFeatures: ['checkout.create'],
    undoFeatures: ['checkout.delete'],
    redoFeatures: ['checkout.create'],
  },
  async execute(rawInput, ctx) {
    const { parsed, customFields } = parseCheckoutInput(withSimpleCheckoutPricingDefault(rawInput), createLinkSchema.parse)
    const scope = resolveCommandScope(ctx)
    const em = resolveLinkCommandEm(ctx)
    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await ctx.beforeTransactionalWrite?.(em, rawInput)
    const aggregate = splitCartTemplateLinesBody(rawInput)
    if (aggregate.present) {
      return saveAggregateLines(ctx, aggregate.rawLines,
        async (parentCtx) => await createLinkCommand.execute(aggregate.linkBody, parentCtx),
        (result) => result.id)
    }

    let sourceValues = parsed
    let templateCustomFields: Record<string, unknown> = {}
    if (parsed.templateId) {
      const template = await findOneWithDecryption(em, CheckoutLinkTemplate, {
        id: parsed.templateId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
      }, undefined, scope)
      if (!template) throw new CrudHttpError(404, { error: 'Template not found' })
      sourceValues = toTemplateOrLinkMutationInput(template, {
        ...pickExplicitParsedOverrides(rawInput, parsed),
        templateId: template.id,
      })
      const loaded = await loadCustomFieldValues({
        em,
        entityId: CHECKOUT_ENTITY_IDS.template,
        recordIds: [template.id],
        tenantIdByRecord: { [template.id]: scope.tenantId },
        organizationIdByRecord: { [template.id]: scope.organizationId },
      })
      templateCustomFields = resolveLoadedCheckoutCustomFields(loaded[template.id])
    }

    validateDescriptorCurrencies(sourceValues.gatewayProviderKey ?? null, deriveConfiguredCurrencies(sourceValues))
    const descriptorService = ctx.container.resolve('paymentGatewayDescriptorService') as PaymentGatewayDescriptorService
    await ensureGatewayProviderConfigured(sourceValues.gatewayProviderKey ?? null, descriptorService, scope)
    ensurePayerFieldsCollected(sourceValues)
    if (isCheckoutLinkPublic(sourceValues.status) && !sourceValues.gatewayProviderKey) {
      throw new CrudHttpError(422, { error: 'A payment gateway must be configured before this link can be published' })
    }
    const slug = await ensureUniqueSlug(
      em,
      scope,
      sourceValues.slug ?? null,
      sourceValues.title ?? sourceValues.name,
    )
    const flatRateShipping = await resolveFlatRateShipping(ctx.container, scope, sourceValues.flatRateShipping)
    const { values: roundedValues, roundedAmounts } = await roundCheckoutConfiguredAmountsWithReport(ctx.container, scope, sourceValues)
    const link = em.create(CheckoutLink, {
      ...roundedValues,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      completionCount: 0,
      activeReservationCount: 0,
      isLocked: false,
      ...toStoredCheckoutAmounts(roundedValues),
      flatRateShipping: flatRateShipping ?? null,
      slug,
      passwordHash: await hashCheckoutPassword(sourceValues.password),
    } as any)
    em.persist(link)
    await em.flush()
    await setCustomFieldsIfAny({
      dataEngine,
      ...(ctx.transactionalEm ? { transactionalEm: ctx.transactionalEm } : {}),
      entityId: CHECKOUT_ENTITY_IDS.link,
      recordId: link.id,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      values: { ...templateCustomFields, ...customFields },
    })
    await emitLinkEvent(ctx, 'checkout.link.created', {
      id: link.id,
      slug: link.slug,
      status: link.status,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    }, organizationEventScope(scope)).catch(() => undefined)
    if (link.status === 'active') {
      await emitLinkEvent(ctx, 'checkout.link.published', {
        id: link.id,
        slug: link.slug,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      }).catch(() => undefined)
    }
    return { id: link.id, slug: link.slug, ...(roundedAmounts.length > 0 ? { roundedAmounts } : {}) }
  },
  captureAfter: async (input, result, ctx) => {
    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()
    const scope = resolveCommandScope(ctx)
    const link = await findOneWithDecryption(em, CheckoutLink, { id: result.id, ...scope }, undefined, scope)
    if (!link) return null
    const custom = await loadCustomFieldSnapshot(em, {
      entityId: CHECKOUT_ENTITY_IDS.link,
      recordId: link.id,
      tenantId: link.tenantId,
      organizationId: link.organizationId,
    })
    const snapshot = captureLinkSnapshot(link, custom)
    if (readAggregateChildOperations(result) !== undefined) snapshot.cartTemplateLines = await captureAggregateLines(ctx, link.id)
    return snapshot
  },
  buildLog: async ({ result, snapshots }) => {
    const { translate } = await resolveTranslations()
    const after = snapshots.after as CheckoutLinkSnapshot | null | undefined
    return {
      actionLabel: translate('checkout.audit.links.create', 'Create pay link'),
      resourceKind: 'checkout.link',
      resourceId: result.id,
      tenantId: after?.tenantId ?? null,
      organizationId: after?.organizationId ?? null,
      snapshotAfter: after ? toCheckoutAuditSnapshot(after) : null,
      payload: {
        undo: {
          after: after ?? null,
          ...(readAggregateChildOperations(result) ? { cartTemplateChildren: readAggregateChildOperations(result) } : {}),
        } satisfies CheckoutLinkUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const undo = extractUndoPayload<CheckoutLinkUndoPayload>(logEntry)
    const after = undo?.after
    if (!after) return
    if (after.cartTemplateLines) {
      await assertAggregateReplayVersion(ctx, logEntry, after, 'undo')
      await undoAggregateChildren(ctx, after.id, undo?.cartTemplateChildren ?? [])
    }
    const scope = resolveUndoScope(ctx, after)
    const em = resolveLinkCommandEm(ctx)
    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    const reset = buildCustomFieldResetMap(undefined, after.custom)
    if (Object.keys(reset).length) {
      await setCustomFieldsIfAny({
        dataEngine,
        ...(ctx.transactionalEm ? { transactionalEm: ctx.transactionalEm } : {}),
        entityId: CHECKOUT_ENTITY_IDS.link,
        recordId: after.id,
        tenantId: after.tenantId,
        organizationId: after.organizationId,
        values: reset,
        notify: false,
      })
    }
    const link = await em.findOne(CheckoutLink, { id: after.id, ...scope })
    if (!link) return
    link.deletedAt = new Date()
    touchCheckoutLinkVersion(link)
    await em.flush()
    if (after.cartTemplateLines) {
      await recordAggregateUndoVersion(ctx, logEntry, link)
      await emitLinkEvent(ctx, 'checkout.link.deleted', { id: link.id, slug: link.slug,
        tenantId: link.tenantId, organizationId: link.organizationId }, organizationEventScope(link))
    }
  },
  redo: async ({ logEntry, ctx }) => {
    const after = resolveRedoSnapshot<CheckoutLinkSnapshot>(logEntry)
    if (!after) throw new CrudHttpError(400, { error: '[internal] redo snapshot unavailable for checkout link create' })
    const scope = resolveUndoScope(ctx, after)
    const em = resolveLinkCommandEm(ctx)
    if (after.cartTemplateLines) await assertAggregateReplayVersion(ctx, logEntry, { ...after, cartTemplateLines: [] }, 'redo')
    await ctx.beforeTransactionalWrite?.(em, {})
    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    let link = await findOneWithDecryption(em, CheckoutLink, { id: after.id, ...scope }, {}, scope)
    if (link) {
      restoreLinkFromSnapshot(link, after)
      link.deletedAt = null
      link.slug = await resolveRestoredLinkSlug(em, after)
    } else {
      link = em.create(CheckoutLink, {
        ...createLinkFromSnapshot(after),
        slug: await resolveRestoredLinkSlug(em, after),
      })
      em.persist(link)
    }
    await em.flush()
    const reset = buildCustomFieldResetMap(after.custom, undefined)
    if (Object.keys(reset).length) {
      await setCustomFieldsIfAny({
        dataEngine,
        ...(ctx.transactionalEm ? { transactionalEm: ctx.transactionalEm } : {}),
        entityId: CHECKOUT_ENTITY_IDS.link,
        recordId: after.id,
        tenantId: after.tenantId,
        organizationId: after.organizationId,
        values: reset,
        notify: false,
      })
    }
    await emitLinkEvent(ctx, 'checkout.link.created', {
      id: link.id,
      slug: link.slug,
      status: link.status,
      tenantId: after.tenantId,
      organizationId: after.organizationId,
    }, organizationEventScope(after)).catch(() => undefined)
    if (link.status === 'active') {
      await emitLinkEvent(ctx, 'checkout.link.published', {
        id: link.id,
        slug: link.slug,
        tenantId: after.tenantId,
        organizationId: after.organizationId,
      }).catch(() => undefined)
    }
    touchCheckoutLinkVersion(link)
    await em.flush()
    const result = { id: link.id, slug: link.slug }
    if (after.cartTemplateLines) {
      const undo = extractUndoPayload<CheckoutLinkUndoPayload>(logEntry)
      return redoAggregateChildren(ctx, link.id, undo?.cartTemplateChildren ?? [], result)
    }
    return result
  },
}

const updateLinkCommand: CommandHandler<Record<string, unknown>, { ok: true; slug: string; roundedAmounts?: CheckoutRoundedAmount[] }> = {
  id: 'checkout.link.update',
  stabilizeReplay: async ({ ctx, logEntry }) => {
    const saved = extractUndoPayload<CheckoutLinkUndoPayload>(logEntry)
    const snapshot = saved?.before ?? saved?.after
    if (snapshot) {
      resolveUndoScope(ctx, snapshot)
      await lockCheckoutLinkAggregate(ctx, snapshot.id)
    }
  },
  atomicWrite: true,
  atomicReplay: true,
  prepareSnapshotInsideTransaction: true,
  replayAuthorization: { features: ['checkout.edit'] },
  async prepare(rawInput, ctx) {
    const { parsed } = parseCheckoutInput(rawInput, updateLinkSchema.parse)
    const scope = resolveCommandScope(ctx)
    const em = resolveLinkCommandEm(ctx)
    const link = await findOneWithDecryption(em, CheckoutLink, {
      id: parsed.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    }, undefined, scope)
    if (!link) return {}
    const custom = await loadCustomFieldSnapshot(em, {
      entityId: CHECKOUT_ENTITY_IDS.link,
      recordId: link.id,
      tenantId: link.tenantId,
      organizationId: link.organizationId,
    })
    const before = captureLinkSnapshot(link, custom)
    if (splitCartTemplateLinesBody(rawInput).present) before.cartTemplateLines = await captureAggregateLines(ctx, link.id)
    return { before }
  },
  async execute(rawInput, ctx) {
    const { parsed, customFields } = parseCheckoutInput(rawInput, updateLinkSchema.parse)
    const scope = resolveCommandScope(ctx)
    const em = resolveLinkCommandEm(ctx)
    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    const link = await lockCheckoutLinkAggregate(ctx, parsed.id)
    if (!link || link.deletedAt) throw new CrudHttpError(404, { error: 'Link not found' })
    await enforceCommandOptimisticLockWithGuards(ctx.container, {
      resourceKind: 'checkout.link',
      resourceId: link.id,
      current: link.updatedAt ?? null,
      request: ctx.request ?? null,
    })
    if (link.isLocked) {
      throw new CrudHttpError(422, { error: 'This link has active transactions and cannot be edited' })
    }
    await ctx.beforeTransactionalWrite?.(em, rawInput)
    const aggregate = splitCartTemplateLinesBody(rawInput)
    if (aggregate.present) {
      return saveAggregateLines(ctx, aggregate.rawLines,
        async (parentCtx) => await updateLinkCommand.execute(aggregate.linkBody, parentCtx),
        () => parsed.id, parsed.id)
    }
    const nextValues = toTemplateOrLinkMutationInput(link, parsed)
    if (!isAggregateParentWrite(ctx) && Object.prototype.hasOwnProperty.call(rawInput, 'flatRateShipping')
      && nextValues.checkoutType === 'simple_checkout') {
      const rows = await loadLiveCartTemplateLines(em, link.id, scope)
      await assertFlatRateMatchesLineCurrency(nextValues.flatRateShipping?.currencyCode, rows[0]?.currencyCode)
    }
    validateDescriptorCurrencies(
      parsed.gatewayProviderKey ?? link.gatewayProviderKey ?? null,
      deriveConfiguredCurrencies(nextValues),
    )
    const descriptorService = ctx.container.resolve('paymentGatewayDescriptorService') as PaymentGatewayDescriptorService
    await ensureGatewayProviderConfigured(nextValues.gatewayProviderKey ?? null, descriptorService, scope)
    const isStatusOnlyDeactivation = parsed.status === 'inactive'
      && Object.keys(rawInput).every((key) => key === 'id' || key === 'status')
    if (!isStatusOnlyDeactivation) ensurePayerFieldsCollected(nextValues)
    if (isCheckoutLinkPublic(nextValues.status) && !nextValues.gatewayProviderKey) {
      throw new CrudHttpError(422, { error: 'A payment gateway must be configured before this link can be published' })
    }
    const slug = parsed.slug !== undefined || parsed.name !== undefined || parsed.title !== undefined
      ? await ensureUniqueSlug(em, scope, parsed.slug ?? link.slug, parsed.title ?? parsed.name ?? link.title ?? link.name, link.id)
      : link.slug
    const passwordHash = parsed.password !== undefined ? await hashCheckoutPassword(parsed.password) : link.passwordHash
    const previousStatus = link.status
    const flatRateShipping = await resolveFlatRateShipping(ctx.container, scope, parsed.flatRateShipping)
    const { values: roundedValues, roundedAmounts } = await roundCheckoutConfiguredAmountsWithReport(ctx.container, scope, nextValues)
    Object.assign(link, {
      ...parsed,
      ...toStoredCheckoutAmounts(roundedValues),
      priceListItems: roundedValues.priceListItems,
      ...(flatRateShipping !== undefined ? { flatRateShipping } : {}),
      slug,
      passwordHash,
    })
    touchCheckoutLinkVersion(link)
    await em.flush()
    await setCustomFieldsIfAny({
      dataEngine,
      ...(ctx.transactionalEm ? { transactionalEm: ctx.transactionalEm } : {}),
      entityId: CHECKOUT_ENTITY_IDS.link,
      recordId: link.id,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      values: customFields,
    })
    await emitLinkEvent(ctx, 'checkout.link.updated', {
      id: link.id,
      slug: link.slug,
      status: link.status,
      previousStatus,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    }, organizationEventScope(scope)).catch(() => undefined)
    if (previousStatus !== 'active' && link.status === 'active') {
      await emitLinkEvent(ctx, 'checkout.link.published', {
        id: link.id,
        slug: link.slug,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      }).catch(() => undefined)
    }
    return { ok: true, slug: link.slug, ...(roundedAmounts.length > 0 ? { roundedAmounts } : {}) }
  },
  captureAfter: async (input, result, ctx) => {
    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()
    const scope = resolveCommandScope(ctx)
    const link = await findOneWithDecryption(em, CheckoutLink, { id: readCommandId(input, '[internal] checkout link snapshot requires its id'), ...scope, deletedAt: null }, undefined, scope)
    if (!link) return null
    const custom = await loadCustomFieldSnapshot(em, {
      entityId: CHECKOUT_ENTITY_IDS.link,
      recordId: link.id,
      tenantId: link.tenantId,
      organizationId: link.organizationId,
    })
    const snapshot = captureLinkSnapshot(link, custom)
    if (readAggregateChildOperations(result) !== undefined) snapshot.cartTemplateLines = await captureAggregateLines(ctx, link.id)
    return snapshot
  },
  buildLog: async ({ snapshots, result }) => {
    const { translate } = await resolveTranslations()
    const before = snapshots.before as CheckoutLinkSnapshot | null | undefined
    const after = snapshots.after as CheckoutLinkSnapshot | null | undefined
    return {
      actionLabel: translate('checkout.audit.links.update', 'Update pay link'),
      resourceKind: 'checkout.link',
      resourceId: after?.id ?? before?.id ?? null,
      tenantId: after?.tenantId ?? before?.tenantId ?? null,
      organizationId: after?.organizationId ?? before?.organizationId ?? null,
      snapshotBefore: before ? toCheckoutAuditSnapshot(before) : null,
      snapshotAfter: after ? toCheckoutAuditSnapshot(after) : null,
      payload: {
        undo: {
          before: before ?? null,
          after: after ?? null,
          ...(readAggregateChildOperations(result) ? { cartTemplateChildren: readAggregateChildOperations(result) } : {}),
        } satisfies CheckoutLinkUndoPayload,
      },
      context: result.slug ? { slug: result.slug } : null,
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const undo = extractUndoPayload<CheckoutLinkUndoPayload>(logEntry)
    const before = undo?.before
    const after = undo?.after
    if (!before) return
    if (after?.cartTemplateLines) {
      await assertAggregateReplayVersion(ctx, logEntry, after, 'undo')
      await undoAggregateChildren(ctx, before.id, undo?.cartTemplateChildren ?? [])
    }
    const scope = resolveUndoScope(ctx, before)
    const em = resolveLinkCommandEm(ctx)
    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    const link = await em.findOne(CheckoutLink, { id: before.id, ...scope, deletedAt: null })
    if (!link) return
    if (link.isLocked) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(422, {
        error: translate('checkout.errors.links.lockedEdit', 'This link has active transactions and cannot be edited'),
      })
    }
    const previousStatus = link.status
    restoreLinkFromSnapshot(link, before)
    link.slug = await resolveRestoredLinkSlug(em, before)
    await em.flush()
    const reset = buildCustomFieldResetMap(before.custom, after?.custom)
    if (Object.keys(reset).length) {
      await setCustomFieldsIfAny({
        dataEngine,
        ...(ctx.transactionalEm ? { transactionalEm: ctx.transactionalEm } : {}),
        entityId: CHECKOUT_ENTITY_IDS.link,
        recordId: before.id,
        tenantId: before.tenantId,
        organizationId: before.organizationId,
        values: reset,
        notify: false,
      })
    }
    if (after?.cartTemplateLines) {
      await recordAggregateUndoVersion(ctx, logEntry, link)
      await emitLinkEvent(ctx, 'checkout.link.updated', { id: link.id, slug: link.slug, status: link.status, previousStatus,
        tenantId: link.tenantId, organizationId: link.organizationId }, organizationEventScope(link))
      if (previousStatus !== 'active' && link.status === 'active') {
        await emitLinkEvent(ctx, 'checkout.link.published', { id: link.id, slug: link.slug,
          tenantId: link.tenantId, organizationId: link.organizationId })
      }
    }
  },
  redo: async ({ input, logEntry, ctx }) => {
    const undo = extractUndoPayload<CheckoutLinkUndoPayload>(logEntry)
    const before = undo?.before
    const after = undo?.after
    if (!before?.cartTemplateLines || !after?.cartTemplateLines) {
      return updateLinkCommand.execute(splitCartTemplateLinesBody(input).linkBody, ctx)
    }
    const link = await assertAggregateReplayVersion(ctx, logEntry, before, 'redo')
    const em = resolveLinkCommandEm(ctx)
    await ctx.beforeTransactionalWrite?.(em, input)
    const previousStatus = link.status
    restoreLinkFromSnapshot(link, after)
    link.slug = await resolveRestoredLinkSlug(em, after)
    touchCheckoutLinkVersion(link)
    await em.flush()
    const reset = buildCustomFieldResetMap(after.custom, before.custom)
    await setCustomFieldsIfAny({ dataEngine: ctx.container.resolve('dataEngine'), entityId: CHECKOUT_ENTITY_IDS.link,
      recordId: link.id, ...resolveCommandScope(ctx), values: reset, notify: false, transactionalEm: ctx.transactionalEm })
    const result = { ok: true as const, slug: link.slug }
    await redoAggregateChildren(ctx, link.id, undo?.cartTemplateChildren ?? [], result)
    touchCheckoutLinkVersion(link)
    await em.flush()
    await emitLinkEvent(ctx, 'checkout.link.updated', { id: link.id, slug: link.slug, status: link.status, previousStatus,
      tenantId: link.tenantId, organizationId: link.organizationId }, organizationEventScope(link))
    if (previousStatus !== 'active' && link.status === 'active') {
      await emitLinkEvent(ctx, 'checkout.link.published', { id: link.id, slug: link.slug,
        tenantId: link.tenantId, organizationId: link.organizationId })
    }
    return result
  },
}

const deleteLinkCommand: CommandHandler<Record<string, unknown>, { ok: true }> = {
  id: 'checkout.link.delete',
  replayAuthorization: {
    undoFeatures: ['checkout.create'],
    redoFeatures: ['checkout.delete'],
  },
  async prepare(rawInput, ctx) {
    const linkId = readCommandId(rawInput, 'Link id is required')
    const scope = resolveCommandScope(ctx)
    const em = resolveLinkCommandEm(ctx)
    const link = await findOneWithDecryption(em, CheckoutLink, {
      id: linkId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    }, undefined, scope)
    if (!link) return {}
    const custom = await loadCustomFieldSnapshot(em, {
      entityId: CHECKOUT_ENTITY_IDS.link,
      recordId: link.id,
      tenantId: link.tenantId,
      organizationId: link.organizationId,
    })
    return { before: captureLinkSnapshot(link, custom) }
  },
  async execute(rawInput, ctx) {
    const linkId = readCommandId(rawInput, 'Link id is required')
    const scope = resolveCommandScope(ctx)
    const em = resolveLinkCommandEm(ctx)
    const link = await findOneWithDecryption(em, CheckoutLink, {
      id: linkId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    }, undefined, scope)
    if (!link) throw new CrudHttpError(404, { error: 'Link not found' })
    await enforceCommandOptimisticLockWithGuards(ctx.container, {
      resourceKind: 'checkout.link',
      resourceId: link.id,
      current: link.updatedAt ?? null,
      request: ctx.request ?? null,
    })
    const activeCount = await em.count(CheckoutTransaction, {
      linkId: link.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      status: { $in: ACTIVE_TRANSACTION_STATUSES as Array<CheckoutTransaction['status']> },
    })
    if (activeCount > 0) {
      throw new CrudHttpError(422, { error: 'This link has active transactions and cannot be deleted' })
    }
    link.deletedAt = new Date()
    await em.flush()
    await emitLinkEvent(ctx, 'checkout.link.deleted', {
      id: link.id,
      slug: link.slug,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    }, organizationEventScope(scope)).catch(() => undefined)
    return { ok: true }
  },
  buildLog: async ({ snapshots, input }) => {
    const { translate } = await resolveTranslations()
    const before = snapshots.before as CheckoutLinkSnapshot | null | undefined
    return {
      actionLabel: translate('checkout.audit.links.delete', 'Delete pay link'),
      resourceKind: 'checkout.link',
      resourceId: before?.id ?? readCommandId(input, 'Link id is required'),
      tenantId: before?.tenantId ?? null,
      organizationId: before?.organizationId ?? null,
      snapshotBefore: before ? toCheckoutAuditSnapshot(before) : null,
      payload: {
        undo: {
          before: before ?? null,
        } satisfies CheckoutLinkUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const before = extractUndoPayload<CheckoutLinkUndoPayload>(logEntry)?.before
    if (!before) return
    const scope = resolveUndoScope(ctx, before)
    const em = resolveLinkCommandEm(ctx)
    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    let link = await em.findOne(CheckoutLink, { id: before.id, ...scope })
    if (link) {
      restoreLinkFromSnapshot(link, before)
      link.slug = await resolveRestoredLinkSlug(em, before)
    } else {
      link = em.create(CheckoutLink, {
        ...createLinkFromSnapshot(before),
        slug: await resolveRestoredLinkSlug(em, before),
      })
      em.persist(link)
    }
    await em.flush()
    const reset = buildCustomFieldResetMap(before.custom, undefined)
    if (Object.keys(reset).length) {
      await setCustomFieldsIfAny({
        dataEngine,
        ...(ctx.transactionalEm ? { transactionalEm: ctx.transactionalEm } : {}),
        entityId: CHECKOUT_ENTITY_IDS.link,
        recordId: before.id,
        tenantId: before.tenantId,
        organizationId: before.organizationId,
        values: reset,
        notify: false,
      })
    }
  },
}

type ReleaseLinkReservationsResult = {
  ok: true
  releasedCount: number
  activeReservationCount: number
  isLocked: boolean
}

function isStatusConflictError(error: unknown): boolean {
  if (!isCrudHttpError(error) || error.status !== 409) return false
  const code = (error.body as Record<string, unknown> | undefined)?.code
  return code === 'concurrent_status_update' || code === 'invalid_status_transition'
}

function tryResolvePaymentGatewayService(container: { resolve: (name: string) => unknown }): PaymentGatewayService | null {
  try {
    return (container.resolve('paymentGatewayService') as PaymentGatewayService | null) ?? null
  } catch {
    return null
  }
}

const releaseLinkReservationsCommand: CommandHandler<Record<string, unknown>, ReleaseLinkReservationsResult> = {
  id: 'checkout.link.releaseReservations',
  async prepare(rawInput, ctx) {
    const linkId = readCommandId(rawInput, 'Link id is required')
    const scope = resolveCommandScope(ctx)
    const em = resolveLinkCommandEm(ctx)
    const link = await findOneWithDecryption(em, CheckoutLink, {
      id: linkId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    }, undefined, scope)
    if (!link) return {}
    return { before: captureLinkSnapshot(link) }
  },
  async execute(rawInput, ctx) {
    const linkId = readCommandId(rawInput, 'Link id is required')
    const scope = resolveCommandScope(ctx)
    const em = resolveLinkCommandEm(ctx)
    const commandBus = ctx.container.resolve('commandBus') as CommandBus
    const link = await findOneWithDecryption(em, CheckoutLink, {
      id: linkId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    }, undefined, scope)
    if (!link) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(404, { error: translate('checkout.errors.links.notFound', 'Payment link not found') })
    }
    await enforceCommandOptimisticLockWithGuards(ctx.container, {
      resourceKind: 'checkout.link',
      resourceId: link.id,
      current: link.updatedAt ?? null,
      request: ctx.request ?? null,
    })

    const unpaidReservations = await findWithDecryption(
      em,
      CheckoutTransaction,
      {
        linkId: link.id,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        $or: [
          { status: 'pending' },
          { status: 'processing', gatewayTransactionId: null },
          { status: 'processing', paymentStatus: 'pending' },
        ],
      },
      { orderBy: { createdAt: 'ASC', id: 'ASC' }, limit: 500 },
      scope,
    )

    let releasedCount = 0
    for (const transaction of unpaidReservations) {
      let paymentStatus = 'expired'
      let cancelledAtGateway = false
      if (transaction.gatewayTransactionId) {
        const paymentGatewayService = tryResolvePaymentGatewayService(ctx.container)
        if (!paymentGatewayService) {
          logger.warn('Payment gateway service unavailable; skipping staff reservation release for gateway-backed transaction', {
            linkId: link.id,
            transactionId: transaction.id,
            gatewayTransactionId: transaction.gatewayTransactionId,
          })
          continue
        }
        try {
          const polledStatus = await paymentGatewayService.getPaymentStatus(transaction.gatewayTransactionId, scope)
          const gatewayTransaction = typeof paymentGatewayService.findTransaction === 'function'
            ? await paymentGatewayService.findTransaction(transaction.gatewayTransactionId, scope)
            : null
          const recordedStatus = gatewayTransaction?.unifiedStatus
          const gatewayStatus = recordedStatus === 'refunded'
            || (recordedStatus === 'partially_refunded' && polledStatus.status !== 'refunded')
            ? recordedStatus
            : polledStatus.status

          if (gatewayStatus === 'captured' || gatewayStatus === 'authorized') {
            try {
              await commandBus.execute('checkout.transaction.updateStatus', {
                input: {
                  id: transaction.id,
                  status: 'completed',
                  paymentStatus: gatewayStatus,
                  gatewayTransactionId: transaction.gatewayTransactionId,
                  organizationId: scope.organizationId,
                  tenantId: scope.tenantId,
                },
                ctx,
              })
            } catch (error) {
              if (!isStatusConflictError(error)) throw error
            }
            continue
          }
          if (gatewayStatus === 'partially_captured' || gatewayStatus === 'partially_refunded') {
            logger.warn('Gateway session has captured funds; skipping staff reservation release', {
              linkId: link.id,
              transactionId: transaction.id,
              gatewayTransactionId: transaction.gatewayTransactionId,
              gatewayStatus,
            })
            continue
          }
          if (gatewayStatus === 'refunded') {
            paymentStatus = 'refunded'
          } else if (gatewayStatus === 'cancelled') {
            cancelledAtGateway = true
          } else if (!['failed', 'expired'].includes(gatewayStatus)) {
            const cancellation = await paymentGatewayService.cancelPayment(
              transaction.gatewayTransactionId,
              'Checkout reservation released by staff',
              scope,
              `checkout-release-${transaction.id}`,
            )
            if (cancellation.status === 'captured' || cancellation.status === 'authorized') {
              try {
                await commandBus.execute('checkout.transaction.updateStatus', {
                  input: {
                    id: transaction.id,
                    status: 'completed',
                    paymentStatus: cancellation.status,
                    gatewayTransactionId: transaction.gatewayTransactionId,
                    organizationId: scope.organizationId,
                    tenantId: scope.tenantId,
                  },
                  ctx,
                })
              } catch (error) {
                if (!isStatusConflictError(error)) throw error
              }
              continue
            }
            if (cancellation.status !== 'cancelled') {
              logger.warn('Gateway session was not confirmed cancelled; skipping staff reservation release', {
                linkId: link.id,
                transactionId: transaction.id,
                gatewayTransactionId: transaction.gatewayTransactionId,
                gatewayStatus: cancellation.status,
              })
              continue
            }
            cancelledAtGateway = true
          }
        } catch (error) {
          logger.warn('Gateway verification/cancellation failed during staff reservation release; failing closed', {
            linkId: link.id,
            transactionId: transaction.id,
            gatewayTransactionId: transaction.gatewayTransactionId,
            err: error,
          })
          try {
            getTelemetryRuntime()?.reportError(error, {
              module: 'checkout',
              code: 'checkout.release_reservations_gateway_failed',
            })
          } catch {
            // Never let telemetry reporting mask fail-closed reservation handling.
          }
          continue
        }
      }

      try {
        await commandBus.execute('checkout.transaction.updateStatus', {
          input: {
            id: transaction.id,
            status: 'expired',
            paymentStatus,
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
          },
          ctx,
        })
        releasedCount += 1
      } catch (error) {
        if (isStatusConflictError(error)) {
          const currentStatus = isCrudHttpError(error)
            ? (error.body as Record<string, unknown> | undefined)?.currentStatus
            : undefined
          if (cancelledAtGateway && currentStatus === 'cancelled') {
            releasedCount += 1
          }
          continue
        }
        throw error
      }
    }

    const remainingActiveCount = await em.count(CheckoutTransaction, {
      linkId: link.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      status: { $in: ACTIVE_TRANSACTION_STATUSES as Array<CheckoutTransaction['status']> },
    })

    if (remainingActiveCount === 0) {
      await em.transactional(async (tx) => {
        const scopeParams = [link.id, scope.organizationId, scope.tenantId]
        await tx.execute(
          `SELECT id FROM checkout_links
           WHERE id = ? AND organization_id = ? AND tenant_id = ? AND deleted_at IS NULL
           FOR UPDATE`,
          scopeParams,
        )
        await tx.execute(
          `
            UPDATE checkout_links
            SET active_reservation_count = (
                  SELECT count(*)
                  FROM checkout_sessions s
                  WHERE s.link_id = checkout_links.id
                    AND s.tenant_id = checkout_links.tenant_id
                    AND s.organization_id = checkout_links.organization_id
                    AND s.link_slot_attempt IS NOT NULL
                ),
                is_locked = EXISTS (
                  SELECT 1
                  FROM checkout_sessions s
                  WHERE s.link_id = checkout_links.id
                    AND s.tenant_id = checkout_links.tenant_id
                    AND s.organization_id = checkout_links.organization_id
                    AND s.link_slot_attempt IS NOT NULL
                ),
                updated_at = clock_timestamp()
            WHERE id = ?
              AND organization_id = ?
              AND tenant_id = ?
              AND deleted_at IS NULL
              AND NOT EXISTS (
                SELECT 1
                FROM checkout_transactions
                WHERE link_id = checkout_links.id
                  AND organization_id = checkout_links.organization_id
                  AND tenant_id = checkout_links.tenant_id
                  AND status IN ('pending', 'processing')
              )
          `,
          scopeParams,
        )
      })
    }

    const refreshedLink = await findOneWithDecryption(em, CheckoutLink, {
      id: link.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    }, { refresh: true }, scope)

    const activeReservationCount = refreshedLink?.activeReservationCount ?? remainingActiveCount
    const isLocked = refreshedLink?.isLocked ?? (remainingActiveCount > 0)

    return {
      ok: true,
      releasedCount,
      activeReservationCount,
      isLocked,
    }
  },
  buildLog: async ({ result, snapshots, input }) => {
    const { translate } = await resolveTranslations()
    const before = snapshots.before as CheckoutLinkSnapshot | null | undefined
    return {
      actionLabel: translate('checkout.audit.links.releaseReservations', 'Release unpaid pay-link reservations'),
      resourceKind: 'checkout.link',
      resourceId: before?.id ?? readCommandId(input, 'Link id is required'),
      tenantId: before?.tenantId ?? null,
      organizationId: before?.organizationId ?? null,
      snapshotBefore: before ? toCheckoutAuditSnapshot(before) : null,
      context: {
        releasedCount: result.releasedCount,
        activeReservationCount: result.activeReservationCount,
        isLocked: result.isLocked,
      },
    }
  },
}

registerCommand(createLinkCommand)
registerCommand(updateLinkCommand)
registerCommand(deleteLinkCommand)
registerCommand(releaseLinkReservationsCommand)

export function serializeLinkRecord(record: CheckoutLink) {
  // completionCount is link-only state (templates have no completions), so it is
  // added here rather than in the shared template/link serializer. It is the
  // observable proof that a terminal transaction was applied exactly once, which
  // TC-CHKT-043 asserts and could not previously read from any API.
  return { ...serializeTemplateOrLink(record), completionCount: record.completionCount ?? 0 }
}
