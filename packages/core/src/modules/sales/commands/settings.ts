import { LockMode } from '@mikro-orm/core'
import { z } from 'zod'
import { buildOptimisticLockConflictBody, enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { DEFAULT_ORDER_NUMBER_FORMAT, DEFAULT_QUOTE_NUMBER_FORMAT } from '../lib/documentNumberTokens'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type {
  CommandHandler,
  CommandReplayAuthorizationArgs,
  CommandRuntimeContext,
  CommandUndoLogEntry,
} from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import { sql } from 'kysely'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { SalesQuoteCustomerSettings, SalesSettings, type SalesQuoteTrackingMode } from '../data/entities'
import {
  quoteCustomerSettingsSaveSchema,
  quoteValiditySettingsSaveSchema,
  salesSettingsUpsertSchema,
  type QuoteCustomerSettingsSaveInput,
  type QuoteValiditySettingsSaveInput,
  type SalesSettingsUpsertInput,
} from '../data/validators'
import { ensureOrganizationScope, ensureTenantScope } from './shared'
import { SalesDocumentNumberGenerator } from '../services/salesDocumentNumberGenerator'

async function ensureNumberEditPermission(
  ctx: CommandRuntimeContext,
  scope: { tenantId: string; organizationId: string }
) {
  const rbac = ctx.container.resolve('rbacService') as RbacService | null
  const auth = ctx.auth
  if (!rbac || !auth?.sub) return
  const ok = await rbac.userHasAllFeatures(auth.sub, ['sales.documents.number.edit'], scope)
  if (!ok) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(403, {
      error: translate('sales.documents.errors.number_edit_forbidden', 'Document number cannot be edited.'),
    })
  }
}

export async function loadSalesSettings(
  em: EntityManager,
  params: { tenantId: string; organizationId: string },
  options: { lockMode?: LockMode } = {},
): Promise<SalesSettings | null> {
  return findOneWithDecryption(em, SalesSettings, {
    tenantId: params.tenantId,
    organizationId: params.organizationId,
  }, options, params)
}

const saveSalesSettingsCommand: CommandHandler<
  SalesSettingsUpsertInput,
  {
    settingsId: string
    orderNumberFormat: string
    quoteNumberFormat: string
    nextOrderNumber: number
    nextQuoteNumber: number
    orderCustomerEditableStatuses: string[] | null
    orderAddressEditableStatuses: string[] | null
  }
> = {
  id: 'sales.settings.save',
  async execute(rawInput, ctx) {
    const input = salesSettingsUpsertSchema.parse(rawInput)
    ensureTenantScope(ctx, input.tenantId)
    ensureOrganizationScope(ctx, input.organizationId)

    const generator = ctx.container.resolve('salesDocumentNumberGenerator') as SalesDocumentNumberGenerator
    const current = await generator.peekSequences(input)
    const orderNextNumber =
      input.orderNextNumber && input.orderNextNumber !== current.order ? input.orderNextNumber : undefined
    const quoteNextNumber =
      input.quoteNextNumber && input.quoteNextNumber !== current.quote ? input.quoteNextNumber : undefined
    if (orderNextNumber || quoteNextNumber) {
      await ensureNumberEditPermission(ctx, { tenantId: input.tenantId, organizationId: input.organizationId })
    }

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let settings = await loadSalesSettings(em, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    })

    const orderFormat = input.orderNumberFormat.trim()
    const quoteFormat = input.quoteNumberFormat.trim()

    if (!settings) {
      settings = em.create(SalesSettings, {
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        orderNumberFormat: orderFormat,
        quoteNumberFormat: quoteFormat,
        orderCustomerEditableStatuses: input.orderCustomerEditableStatuses ?? null,
        orderAddressEditableStatuses: input.orderAddressEditableStatuses ?? null,
      })
      em.persist(settings)
    } else {
      settings.orderNumberFormat = orderFormat
      settings.quoteNumberFormat = quoteFormat
      if (input.orderCustomerEditableStatuses !== undefined) {
        settings.orderCustomerEditableStatuses = input.orderCustomerEditableStatuses ?? null
      }
      if (input.orderAddressEditableStatuses !== undefined) {
        settings.orderAddressEditableStatuses = input.orderAddressEditableStatuses ?? null
      }
      settings.updatedAt = new Date()
    }

    await em.flush()

    if (orderNextNumber) {
      await generator.setNextSequence('order', input, orderNextNumber)
    }
    if (quoteNextNumber) {
      await generator.setNextSequence('quote', input, quoteNextNumber)
    }
    const sequences = await generator.peekSequences(input)

    return {
      settingsId: settings.id,
      orderNumberFormat: settings.orderNumberFormat,
      quoteNumberFormat: settings.quoteNumberFormat,
      nextOrderNumber: sequences.order,
      nextQuoteNumber: sequences.quote,
      orderCustomerEditableStatuses: settings.orderCustomerEditableStatuses ?? null,
      orderAddressEditableStatuses: settings.orderAddressEditableStatuses ?? null,
    }
  },
}

registerCommand(saveSalesSettingsCommand)

export const QUOTE_CUSTOMER_SETTINGS_COMMAND_ID = 'sales.settings.quote_customer.save'
export const QUOTE_CUSTOMER_SETTINGS_RESOURCE_KIND = 'sales.quote_customer_settings'
export const QUOTE_VIEWS_MANAGE_FEATURE = 'sales.quote_views.manage'

export type QuoteCustomerSettingsValues = {
  trackingMode: SalesQuoteTrackingMode
  retentionDays: number
  privacyPolicyUrl: string | null
  portalLinksEnabled: boolean
}

export type QuoteCustomerSettingsUndoPayload = {
  settingsId: string
  before: QuoteCustomerSettingsValues
  after: QuoteCustomerSettingsValues
}

export type QuoteCustomerSettingsSaveResult = QuoteCustomerSettingsValues & {
  settingsId: string
  updatedAt: string
}

export const QUOTE_CUSTOMER_SETTINGS_DEFAULTS: QuoteCustomerSettingsValues = {
  trackingMode: 'off',
  retentionDays: 180,
  privacyPolicyUrl: null,
  portalLinksEnabled: false,
}

type QuoteCustomerSettingsLogContext = {
  undo: QuoteCustomerSettingsUndoPayload
  scope: { tenantId: string; organizationId: string }
}

const quoteCustomerSettingsLogContexts = new WeakMap<QuoteCustomerSettingsSaveResult, QuoteCustomerSettingsLogContext>()

function toQuoteCustomerSettingsValues(row: SalesQuoteCustomerSettings): QuoteCustomerSettingsValues {
  return {
    trackingMode: row.trackingMode === 'notice' || row.trackingMode === 'consent' ? row.trackingMode : 'off',
    retentionDays: row.retentionDays,
    privacyPolicyUrl: row.privacyPolicyUrl ?? null,
    portalLinksEnabled: row.portalLinksEnabled === true,
  }
}

export function quoteCustomerTrackingFieldsDiffer(
  left: QuoteCustomerSettingsValues,
  right: QuoteCustomerSettingsValues,
): boolean {
  return (
    left.trackingMode !== right.trackingMode ||
    left.retentionDays !== right.retentionDays ||
    (left.privacyPolicyUrl ?? null) !== (right.privacyPolicyUrl ?? null)
  )
}

function quoteCustomerSettingsEqual(left: QuoteCustomerSettingsValues, right: QuoteCustomerSettingsValues): boolean {
  return !quoteCustomerTrackingFieldsDiffer(left, right) && left.portalLinksEnabled === right.portalLinksEnabled
}

async function throwForbiddenTrackingChange(): Promise<never> {
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(403, {
    error: translate(
      'sales.settings.quoteCustomer.errors.forbiddenTrackingChange',
      'Changing view tracking, retention or the privacy policy link requires permission to manage quote view tracking.',
    ),
  })
}

async function actorHasQuoteViewsManage(
  ctx: CommandRuntimeContext,
  scope: { tenantId: string; organizationId: string },
): Promise<boolean> {
  if (ctx.systemActor === true) return true
  const actorUserId = ctx.auth?.sub
  if (!actorUserId) return false
  const rbac = tryResolve<RbacService>(ctx.container, 'rbacService')
  if (!rbac) return false
  return rbac.userHasAllFeatures(actorUserId, [QUOTE_VIEWS_MANAGE_FEATURE], scope)
}

async function ensureTrackingChangeAllowed(
  ctx: CommandRuntimeContext,
  scope: { tenantId: string; organizationId: string },
  current: QuoteCustomerSettingsValues,
  next: QuoteCustomerSettingsValues,
): Promise<void> {
  if (!quoteCustomerTrackingFieldsDiffer(current, next)) return
  if (await actorHasQuoteViewsManage(ctx, scope)) return
  await throwForbiddenTrackingChange()
}

async function throwQuoteCustomerUndoConflict(): Promise<never> {
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(409, {
    error: translate(
      'sales.settings.quoteCustomer.errors.undoConflict',
      'These settings changed after the action you are undoing. Undo was refused.',
    ),
    code: 'sales.settings.quoteCustomer.errors.undoConflict',
  })
}

async function runInQuoteCustomerSettingsTransaction<TResult>(
  ctx: CommandRuntimeContext,
  work: (tx: EntityManager) => Promise<TResult>,
): Promise<TResult> {
  const callerEm = ctx.transactionalEm
  if (callerEm?.isInTransaction()) return work(callerEm)
  const rootEm = callerEm ?? (ctx.container.resolve('em') as EntityManager).fork()
  return rootEm.transactional(work)
}

async function lockQuoteCustomerSettingsRow(
  tx: EntityManager,
  scope: { tenantId: string; organizationId: string },
): Promise<SalesQuoteCustomerSettings | null> {
  return findOneWithDecryption(
    tx,
    SalesQuoteCustomerSettings,
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
    { lockMode: LockMode.PESSIMISTIC_WRITE },
    scope,
  )
}

export async function ensureQuoteCustomerSettingsRow(
  tx: EntityManager,
  scope: { tenantId: string; organizationId: string },
): Promise<boolean> {
  const now = new Date()
  const inserted = await sql<{ id: string }>`
    insert into sales_quote_customer_settings (tenant_id, organization_id, created_at, updated_at)
    values (${scope.tenantId}::uuid, ${scope.organizationId}::uuid, ${now}, ${now})
    on conflict (tenant_id, organization_id) do nothing
    returning id
  `.execute(tx.getKysely<Record<string, never>>())
  return inserted.rows.length > 0
}

function applyQuoteCustomerValues(row: SalesQuoteCustomerSettings, values: QuoteCustomerSettingsValues): void {
  row.trackingMode = values.trackingMode
  row.retentionDays = values.retentionDays
  row.privacyPolicyUrl = values.privacyPolicyUrl
  row.portalLinksEnabled = values.portalLinksEnabled
  row.updatedAt = new Date()
}

async function executeQuoteCustomerSettingsSave(
  rawInput: unknown,
  ctx: CommandRuntimeContext,
): Promise<QuoteCustomerSettingsSaveResult> {
  const input = quoteCustomerSettingsSaveSchema.parse(rawInput)
  ensureTenantScope(ctx, input.tenantId)
  ensureOrganizationScope(ctx, input.organizationId)
  const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
  const { result, undo } = await runInQuoteCustomerSettingsTransaction(ctx, async (tx) => {
    await ensureQuoteCustomerSettingsRow(tx, scope)
    const row = await lockQuoteCustomerSettingsRow(tx, scope)
    if (!row) throw new Error('[internal] Quote customer settings row is missing after upsert')
    const before = toQuoteCustomerSettingsValues(row)
    const after: QuoteCustomerSettingsValues = {
      trackingMode: input.trackingMode,
      retentionDays: input.retentionDays,
      privacyPolicyUrl: input.privacyPolicyUrl ?? null,
      portalLinksEnabled: input.portalLinksEnabled ?? before.portalLinksEnabled,
    }
    await ensureTrackingChangeAllowed(ctx, scope, before, after)
    await enforceCommandOptimisticLockWithGuards(ctx.container, {
      resourceKind: QUOTE_CUSTOMER_SETTINGS_RESOURCE_KIND,
      resourceId: row.id,
      current: row.updatedAt,
      request: ctx.request ?? null,
    })
    applyQuoteCustomerValues(row, after)
    await tx.flush()
    const saved: QuoteCustomerSettingsSaveResult = {
      settingsId: row.id,
      ...after,
      updatedAt: row.updatedAt.toISOString(),
    }
    return { result: saved, undo: { settingsId: row.id, before, after } }
  })
  quoteCustomerSettingsLogContexts.set(result, { undo, scope })
  return result
}

async function authorizeQuoteCustomerSettingsReplay(
  params: CommandReplayAuthorizationArgs<QuoteCustomerSettingsSaveInput>,
): Promise<void> {
  const payload = extractUndoPayload<QuoteCustomerSettingsUndoPayload>(params.logEntry)
  if (!payload?.before || !payload?.after) return
  if (!quoteCustomerTrackingFieldsDiffer(payload.before, payload.after)) return
  const tenantId = params.logEntry.tenantId ?? params.ctx.auth?.tenantId ?? null
  const organizationId = params.logEntry.organizationId ?? params.ctx.selectedOrganizationId ?? null
  if (!tenantId || !organizationId) return throwForbiddenTrackingChange()
  if (await actorHasQuoteViewsManage(params.ctx, { tenantId, organizationId })) return
  await throwForbiddenTrackingChange()
}

function replayScope(logEntry: CommandUndoLogEntry): { tenantId: string; organizationId: string } | null {
  const tenantId = logEntry.tenantId ?? null
  const organizationId = logEntry.organizationId ?? null
  if (!tenantId || !organizationId) return null
  return { tenantId, organizationId }
}

const saveQuoteCustomerSettingsCommand: CommandHandler<QuoteCustomerSettingsSaveInput, QuoteCustomerSettingsSaveResult> = {
  id: QUOTE_CUSTOMER_SETTINGS_COMMAND_ID,
  authorizeReplay: authorizeQuoteCustomerSettingsReplay,
  async execute(rawInput, ctx) {
    return executeQuoteCustomerSettingsSave(rawInput, ctx)
  },
  async redo({ input, ctx, logEntry }) {
    const payload = extractUndoPayload<QuoteCustomerSettingsUndoPayload>(logEntry)
    const scope = replayScope(logEntry)
    if (!payload?.after || !scope) return executeQuoteCustomerSettingsSave(input, ctx)
    return executeQuoteCustomerSettingsSave({ ...scope, ...payload.after }, ctx)
  },
  buildLog: async ({ result }) => {
    const logContext = quoteCustomerSettingsLogContexts.get(result)
    if (!logContext) return null
    const { undo, scope } = logContext
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('sales.audit.settings.quoteCustomer.save', 'Update quote customer settings'),
      resourceKind: QUOTE_CUSTOMER_SETTINGS_RESOURCE_KIND,
      resourceId: undo.settingsId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      snapshotBefore: undo.before,
      snapshotAfter: undo.after,
      payload: { undo },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<QuoteCustomerSettingsUndoPayload>(logEntry)
    const scope = replayScope(logEntry)
    if (!payload?.before || !payload?.after || !scope) return
    ensureTenantScope(ctx, scope.tenantId)
    ensureOrganizationScope(ctx, scope.organizationId)
    const stale = await runInQuoteCustomerSettingsTransaction(ctx, async (tx) => {
      const row = await lockQuoteCustomerSettingsRow(tx, scope)
      if (!row || row.id !== payload.settingsId) return true
      if (!quoteCustomerSettingsEqual(toQuoteCustomerSettingsValues(row), payload.after)) return true
      applyQuoteCustomerValues(row, payload.before)
      await tx.flush()
      return false
    })
    if (stale) await throwQuoteCustomerUndoConflict()
  },
}

registerCommand(saveQuoteCustomerSettingsCommand)

export async function loadQuoteCustomerSettingsRow(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
): Promise<SalesQuoteCustomerSettings | null> {
  return findOneWithDecryption(
    em,
    SalesQuoteCustomerSettings,
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
    {},
    scope,
  )
}

const quoteValidityReplayScopeSchema = quoteValiditySettingsSaveSchema.pick({ tenantId: true, organizationId: true })

const quoteValiditySnapshotSchema = z.object({
  id: z.string().uuid(),
  defaultQuoteValidityDays: z.number().int().min(1).max(365),
  updatedAt: z.string().datetime(),
})

type QuoteValiditySnapshot = z.infer<typeof quoteValiditySnapshotSchema>
type QuoteValiditySaveResult = Omit<QuoteValiditySnapshot, 'id'> & { before: QuoteValiditySnapshot }

function snapshotQuoteValidity(settings: SalesSettings): QuoteValiditySnapshot {
  return {
    id: settings.id,
    defaultQuoteValidityDays: settings.defaultQuoteValidityDays,
    updatedAt: settings.updatedAt.toISOString(),
  }
}

async function writeQuoteValidity(
  em: EntityManager,
  settings: SalesSettings,
  days: number,
): Promise<QuoteValiditySaveResult> {
  const before = snapshotQuoteValidity(settings)
  settings.defaultQuoteValidityDays = days
  settings.updatedAt = new Date(Math.max(Date.now(), settings.updatedAt.getTime() + 1))
  await em.flush()
  return { defaultQuoteValidityDays: days, updatedAt: settings.updatedAt.toISOString(), before }
}

async function replayQuoteValidity(
  ctx: CommandRuntimeContext,
  logEntry: CommandUndoLogEntry,
  undo: boolean,
): Promise<QuoteValiditySaveResult> {
  const scope = quoteValidityReplayScopeSchema.parse(logEntry)
  ensureTenantScope(ctx, scope.tenantId)
  ensureOrganizationScope(ctx, scope.organizationId)
  const expected = quoteValiditySnapshotSchema.parse(undo ? logEntry.snapshotAfter : logEntry.snapshotBefore)
  const target = quoteValiditySnapshotSchema.parse(undo ? logEntry.snapshotBefore : logEntry.snapshotAfter)
  const em = ctx.transactionalEm
  if (!em) throw new Error('[internal] Quote validity replay requires a transaction')
  const settings = await loadSalesSettings(em, scope, { lockMode: LockMode.PESSIMISTIC_WRITE })
  if (!settings || settings.id !== expected.id) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(404, { error: translate('sales.settings.errors.load_failed', 'Failed to load sales settings') })
  }
  const actualVersion = settings.updatedAt.toISOString()
  if (settings.defaultQuoteValidityDays !== expected.defaultQuoteValidityDays || (undo && actualVersion !== expected.updatedAt)) {
    throw new CrudHttpError(409, buildOptimisticLockConflictBody(actualVersion, expected.updatedAt))
  }
  await enforceCommandOptimisticLockWithGuards(ctx.container, {
    resourceKind: 'sales.settings', resourceId: settings.id, current: settings.updatedAt, request: ctx.request,
  })
  return writeQuoteValidity(em, settings, target.defaultQuoteValidityDays)
}

const saveQuoteValiditySettingsCommand: CommandHandler<QuoteValiditySettingsSaveInput, QuoteValiditySaveResult> = {
  id: 'sales.settings.quote_validity.save',
  atomicReplay: true,
  async authorizeReplay({ logEntry, ctx }) {
    const scope = quoteValidityReplayScopeSchema.parse(logEntry)
    ensureTenantScope(ctx, scope.tenantId)
    ensureOrganizationScope(ctx, scope.organizationId)
    const rbac = ctx.container.resolve('rbacService') as RbacService
    if (!ctx.auth?.sub || !(await rbac.userHasAllFeatures(ctx.auth.sub, ['sales.settings.manage'], scope))) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(403, { error: translate('sales.documents.errors.forbidden', 'Forbidden') })
    }
  },
  async execute(rawInput, ctx) {
    const input = quoteValiditySettingsSaveSchema.parse(rawInput)
    ensureTenantScope(ctx, input.tenantId)
    ensureOrganizationScope(ctx, input.organizationId)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return em.transactional(async (transactionEm) => {
      let settings = await loadSalesSettings(transactionEm, input, { lockMode: LockMode.PESSIMISTIC_WRITE })
      if (!settings) {
        await transactionEm.upsert(SalesSettings, {
          tenantId: input.tenantId, organizationId: input.organizationId,
          orderNumberFormat: DEFAULT_ORDER_NUMBER_FORMAT, quoteNumberFormat: DEFAULT_QUOTE_NUMBER_FORMAT,
          updatedAt: new Date(),
        }, { onConflictFields: ['organizationId', 'tenantId'], onConflictAction: 'ignore' })
        settings = await loadSalesSettings(transactionEm, input, { lockMode: LockMode.PESSIMISTIC_WRITE })
      }
      if (!settings) throw new Error('[internal] Sales settings initialization failed')
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'sales.settings', resourceId: settings.id,
        current: settings.updatedAt, request: ctx.request,
      })
      return writeQuoteValidity(transactionEm, settings, input.defaultQuoteValidityDays)
    })
  },
  async buildLog({ input, result }) {
    const { before, defaultQuoteValidityDays, updatedAt } = result
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('sales.config.quoteValidity.title', 'Quote validity'),
      resourceKind: 'sales.settings', resourceId: before.id,
      organizationId: input.organizationId, tenantId: input.tenantId,
      snapshotBefore: before, snapshotAfter: { id: before.id, defaultQuoteValidityDays, updatedAt },
    }
  },
  async undo({ ctx, logEntry }) {
    await replayQuoteValidity(ctx, logEntry, true)
  },
  async redo({ ctx, logEntry }) {
    return replayQuoteValidity(ctx, logEntry, false)
  },
}

registerCommand(saveQuoteValiditySettingsCommand)
