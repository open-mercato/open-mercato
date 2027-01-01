import { isDeepStrictEqual } from 'node:util'
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand, type CommandHandler, type CommandRuntimeContext, type CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { assertFound } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import type { CrudEventAction } from '@open-mercato/shared/lib/crud/types'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import { CustomerDealLineCreateReceipt, CustomerDealLineItem, type CustomerDeal } from '../data/entities'
import {
  dealLineCreateSchema,
  dealLineDeleteSchema,
  dealLineUpdateSchema,
  type DealLineCreateInput,
  type DealLineDeleteInput,
  type DealLineUpdateInput,
} from '../data/validators'
import { DEAL_LINE_RESOURCE_KIND, DEAL_RESOURCE_KIND, requireDealLineAccess } from '../lib/dealLineAccess'
import { dealLineChanged, dealVersionRequired, idempotencyKeyReused } from '../lib/dealLineErrors'
import { afterCompanyCommit } from './companyCommit'
import { matchesUndoVersion } from './companyIdentifierRecords'
import { reviewedCompanyVersion } from './companyLock'
import { dealCacheAliases, emitDealLineEffects } from './dealEffects'
import { createdLineValues, editedLineValues, prepareLineInput, type PreparedLineInput } from './dealLineInput'
import {
  dealChildScope,
  dealLineColumns,
  dealLineReceiptSnapshot,
  dealLineSnapshot,
  type DealLineSnapshot,
  type DealLineValues,
} from './dealLineRecords'
import {
  advanceDealVersion,
  applyDealValue,
  dealValueEnvelope,
  dealValueState,
  loadDealLineTotals,
  type DealValueChange,
  type DealValueEnvelope,
  type DealValueState,
} from './dealValue'

export type DealLineResult = DealValueEnvelope & { id: string; updatedAt: string; dealUpdatedAt: string; replayed: boolean }
type DealLineChange = {
  before: DealLineSnapshot | null
  after: DealLineSnapshot
  dealBefore: DealValueState
  dealAfter: DealValueState
}
type Operation = 'create' | 'update' | 'delete'
type Write =
  | { operation: 'create'; input: DealLineCreateInput }
  | { operation: 'update'; input: DealLineUpdateInput }
  | { operation: 'delete'; input: DealLineDeleteInput }
  | { operation: 'undo' | 'redo'; original: Operation; logEntry: CommandUndoLogEntry }
type ReplayWrite = Extract<Write, { original: Operation }>

const changes = new WeakMap<DealLineResult, DealLineChange>()

function readChange({ original, logEntry }: ReplayWrite, translate: TranslateWithFallbackFn): DealLineChange {
  const change = extractUndoPayload<DealLineChange>(logEntry, { dateFields: ['createdAt', 'updatedAt', 'deletedAt'] })
  if (!change?.after || !change.dealBefore || !change.dealAfter) throw dealLineChanged(translate)
  const { before, after } = change
  if (logEntry.resourceId !== after.id || logEntry.tenantId !== after.tenantId || logEntry.organizationId !== after.organizationId ||
      (original === 'create') !== !before || (original === 'delete') !== Boolean(after.deletedAt) ||
      (before && (before.id !== after.id || before.dealId !== after.dealId || before.deletedAt))) throw dealLineChanged(translate)
  return change
}

function replayTarget(write: ReplayWrite, change: DealLineChange, line: DealLineSnapshot, deal: DealValueState, translate: TranslateWithFallbackFn) {
  const { before, after, dealBefore, dealAfter } = change
  if (write.operation === 'undo') {
    if (!isDeepStrictEqual(line, after) || !isDeepStrictEqual(deal, dealAfter)) throw dealLineChanged(translate)
    return { line: before, deal: dealBefore }
  }
  const expected = before ?? { ...after, deletedAt: line.deletedAt }
  if ((!before && !line.deletedAt) || !isDeepStrictEqual(deal, dealBefore) ||
      !matchesUndoVersion(line.updatedAt, after.updatedAt, write.logEntry.updatedAt) ||
      !isDeepStrictEqual(line, { ...expected, updatedAt: line.updatedAt })) throw dealLineChanged(translate)
  return { line: after, deal: dealAfter }
}

function replayedValue(state: DealValueState): DealValueChange {
  return state.valueMode === 'manual' ? { valueMode: 'manual', valueAmount: state.valueAmount } : { valueMode: 'line_items' }
}

function readResponse(response: Record<string, unknown>): DealLineResult {
  return { ...(response as Omit<DealLineResult, 'replayed'>), replayed: true }
}

function lineAction(before: DealLineSnapshot | null, after: DealLineSnapshot): CrudEventAction {
  if (after.deletedAt) return 'deleted'
  return !before || before.deletedAt ? 'created' : 'updated'
}

async function requireDealVersion(ctx: CommandRuntimeContext, deal: CustomerDeal, expected: string | undefined) {
  if (!expected) return
  await enforceCommandOptimisticLockWithGuards(ctx.container, {
    resourceKind: DEAL_RESOURCE_KIND, resourceId: deal.id, current: deal.updatedAt, request: null, expected,
  })
}

async function writeDealLine(write: Write, ctx: CommandRuntimeContext): Promise<DealLineResult> {
  const { translate } = await resolveTranslations()
  if (write.operation === 'create' && !write.input.expectedDealUpdatedAt) throw dealVersionRequired(translate)
  const em = ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em').fork()
  const replay = 'original' in write ? readChange(write, translate) : null
  const target = write.operation === 'create' ? { dealId: write.input.dealId }
    : 'original' in write ? { id: replay!.after.id, dealId: replay!.after.dealId, includeDeleted: true }
    : { id: write.input.id }
  const prepared: PreparedLineInput = write.operation === 'create' || write.operation === 'update'
    ? await prepareLineInput(write, ctx, em, translate)
    : {}
  let deal!: CustomerDeal
  let line!: CustomerDealLineItem
  let before: DealLineSnapshot | null = null
  let dealBefore!: DealValueState
  let valueChange: DealValueChange = {}
  let result!: DealLineResult
  let unchanged = false

  await withAtomicFlush(em, [async () => {
    await ctx.beforeTransactionalWrite?.(em, 'input' in write ? write.input : target)
    const access = await requireDealLineAccess(em, ctx, { ...target, mode: 'manage', lock: true })
    deal = access.deal
    dealBefore = dealValueState(deal)
    if (write.operation === 'create') {
      const scope = dealChildScope(deal)
      const receipt = await findOneWithDecryption(em, CustomerDealLineCreateReceipt, {
        ...scope, clientMutationId: write.input.clientMutationId,
      }, {}, scope)
      if (receipt) {
        const { request, response } = dealLineReceiptSnapshot(receipt)
        if (!isDeepStrictEqual(request, prepared.request)) throw idempotencyKeyReused(translate)
        result = readResponse(response)
        unchanged = true
        return
      }
      await requireDealVersion(ctx, deal, write.input.expectedDealUpdatedAt)
      const values = createdLineValues(write.input, deal, prepared, translate)
      const position = write.input.position ?? (await loadDealLineTotals(em, deal)).nextPosition
      if (write.input.valueMode) valueChange = { valueMode: write.input.valueMode }
      line = em.create(CustomerDealLineItem, { ...scope, ...dealLineColumns({ ...values, position }) })
      em.persist(line)
      return
    }

    line = assertFound(access.line, translate('customers.deals.lineItems.errors.notFound'))
    const expected = 'original' in write
      ? (write.operation === 'undo' ? replay!.after.updatedAt : undefined)
      : await reviewedCompanyVersion(ctx, DEAL_LINE_RESOURCE_KIND, line, write.operation === 'delete' ? 'DELETE' : 'PUT')
    await enforceCommandOptimisticLockWithGuards(ctx.container, {
      resourceKind: DEAL_LINE_RESOURCE_KIND, resourceId: line.id, current: line.updatedAt,
      request: 'original' in write ? null : ctx.request, expected,
    })
    if ('input' in write) await requireDealVersion(ctx, deal, write.input.expectedDealUpdatedAt)
    before = dealLineSnapshot(line)
    let values: DealLineValues | null = null
    if (write.operation === 'update') {
      values = editedLineValues(before, write.input, prepared, translate)
      if (isDeepStrictEqual({ ...before, ...values }, before)) {
        unchanged = true
        return
      }
    } else if ('original' in write) {
      const restored = replayTarget(write, replay!, before, dealBefore, translate)
      if (restored.line && !restored.line.deletedAt) values = restored.line
      valueChange = replayedValue(restored.deal)
    }
    if (values) Object.assign(line, dealLineColumns(values), { deletedAt: null })
    else line.deletedAt = new Date()
    line.updatedAt = new Date(Math.max(Date.now(), before.updatedAt.getTime() + 1))
  }, async () => {
    if (unchanged) return
    applyDealValue(deal, await loadDealLineTotals(em, deal), valueChange, translate)
    advanceDealVersion(deal)
  }, () => {
    if (result) return
    result = {
      id: line.id,
      updatedAt: line.updatedAt.toISOString(),
      dealUpdatedAt: deal.updatedAt.toISOString(),
      ...dealValueEnvelope(deal),
      replayed: false,
    }
    if (write.operation !== 'create') return
    const { replayed: _replayed, ...response } = result
    em.persist(em.create(CustomerDealLineCreateReceipt, {
      ...dealChildScope(deal), clientMutationId: write.input.clientMutationId, request: prepared.request!, response,
    }))
  }], { transaction: true, label: `customers.deal_line_items.${write.operation}` })

  if (unchanged) return result
  const after = dealLineSnapshot(line)
  const action = lineAction(before, after)
  if (write.operation !== 'undo') {
    changes.set(result, { before: action === 'created' ? null : before, after, dealBefore, dealAfter: dealValueState(deal) })
  }
  const emit = write.operation === 'undo' ? emitCrudUndoSideEffects : emitCrudSideEffects
  await afterCompanyCommit(ctx, (engine) => emitDealLineEffects(emit, ctx, engine, { deal, line, action }))
  return result
}

function replayHandlers(operation: Operation): Pick<CommandHandler<unknown, DealLineResult>, 'atomicReplay' | 'buildLog' | 'undo' | 'redo'> {
  return {
    atomicReplay: true,
    async buildLog({ result }) {
      const change = changes.get(result)
      if (!change) return { skipLog: true, replayable: false }
      const { translate } = await resolveTranslations()
      const { id, tenantId, organizationId, dealId } = change.after
      return {
        actionLabel: translate(`customers.audit.dealLineItems.${operation}`),
        resourceKind: DEAL_LINE_RESOURCE_KIND, resourceId: id,
        parentResourceKind: DEAL_RESOURCE_KIND, parentResourceId: dealId,
        tenantId, organizationId, context: { cacheAliases: dealCacheAliases }, redoInput: { id }, payload: { undo: change },
      }
    },
    async undo({ logEntry, ctx }) {
      await writeDealLine({ operation: 'undo', original: operation, logEntry }, ctx)
    },
    redo({ logEntry, ctx }) {
      return writeDealLine({ operation: 'redo', original: operation, logEntry }, ctx)
    },
  }
}

registerCommand({
  id: 'customers.deal_line_items.create',
  replayAuthorization: { features: ['customers.deals.manage'] },
  ...replayHandlers('create'),
  execute: (input, ctx) => writeDealLine({ operation: 'create', input: dealLineCreateSchema.parse(input) }, ctx),
})
registerCommand({
  id: 'customers.deal_line_items.update',
  replayAuthorization: { features: ['customers.deals.manage'] },
  ...replayHandlers('update'),
  execute: (input, ctx) => writeDealLine({ operation: 'update', input: dealLineUpdateSchema.parse(input) }, ctx),
})
registerCommand({
  id: 'customers.deal_line_items.delete',
  replayAuthorization: { features: ['customers.deals.manage'] },
  ...replayHandlers('delete'),
  execute: (input, ctx) => writeDealLine({ operation: 'delete', input: dealLineDeleteSchema.parse(input) }, ctx),
})
