import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandExecuteResult, CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import type { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CheckoutLink } from '../data/entities'
import type { CheckoutLinkCartTemplateLineInput } from '../data/validators'
import { loadLiveCartTemplateLines, prepareLinkCartTemplateLines, resolveCartTemplateTarget, syncLinkCartTemplateLines } from '../lib/cartTemplateLines'
import { captureCartTemplateLineSnapshot, type CheckoutCartTemplateLineSnapshot } from './cartTemplates'
import { resolveCommandScope, type CheckoutLinkSnapshot } from './shared'

export type CartTemplateChildOperation = { id: string; undoToken: string; commandId: string }

type StoredChildOperation = CommandUndoLogEntry & {
  id: string
  commandId: string
  executionState?: string
  parentResourceKind?: string | null
  parentResourceId?: string | null
}

type AggregateActionLogService = {
  findForRecovery(id: string, scope: { tenantId: string; organizationId: string }, em: EntityManager): Promise<StoredChildOperation | null>
  updateTransactionalContext(
    input: { id: string; tenantId: string; organizationId: string; context: Record<string, unknown> },
    em: EntityManager,
  ): Promise<boolean>
}

async function requireAggregateHistory(ctx: CommandRuntimeContext): Promise<AggregateActionLogService> {
  const service = tryResolve<AggregateActionLogService>(ctx.container, 'actionLogService')
  if (!service || typeof service.findForRecovery !== 'function' || typeof service.updateTransactionalContext !== 'function') {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(503, {
      error: translate('checkout.errors.cartTemplate.historyUnavailable', 'This change cannot be saved because its undo history is unavailable. Try again later.'),
      code: 'checkout_link_history_unavailable',
    })
  }
  return service
}

const childCommands = new Set([
  'checkout.cartTemplate.create',
  'checkout.cartTemplate.update',
  'checkout.cartTemplate.delete',
  'checkout.cartTemplate.reorder',
])
const childOperations = new WeakMap<object, CartTemplateChildOperation[]>()
const aggregateParentWrites = new WeakSet<CommandRuntimeContext>()
const REPLAY_STATE_KEY = 'checkoutCartTemplateAggregate'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function aggregateConflict(): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  return new CrudHttpError(409, { error: translate('checkout.errors.cartTemplate.aggregateConflict', 'The link or its cart lines changed. Reload before undoing or redoing this operation.'), code: 'checkout_link_aggregate_conflict' })
}

export function resolveLinkCommandEm(ctx: CommandRuntimeContext): EntityManager {
  return ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em')
}

export function touchCheckoutLinkVersion(link: CheckoutLink): void {
  link.updatedAt = new Date(Math.max(Date.now(), (link.updatedAt?.getTime() ?? 0) + 1))
}

export async function lockCheckoutLinkAggregate(ctx: CommandRuntimeContext, id: string): Promise<CheckoutLink | null> {
  const em = resolveLinkCommandEm(ctx)
  const scope = resolveCommandScope(ctx)
  return findOneWithDecryption(em, CheckoutLink, { id, ...scope },
    ctx.transactionalEm ? { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } : undefined, scope)
}

export async function captureAggregateLines(ctx: CommandRuntimeContext, linkId: string): Promise<CheckoutCartTemplateLineSnapshot[]> {
  const rows = await loadLiveCartTemplateLines(resolveLinkCommandEm(ctx), linkId, resolveCommandScope(ctx))
  return rows.map(captureCartTemplateLineSnapshot)
}

function childContext(ctx: CommandRuntimeContext): CommandRuntimeContext {
  return { ...ctx, operationId: undefined, beforeTransactionalWrite: undefined }
}

function captureChildOperation(execution: CommandExecuteResult<unknown>, commandId: string, linkId: string, scope: { tenantId: string; organizationId: string }): CartTemplateChildOperation {
  const entry: unknown = execution.logEntry
  if (!childCommands.has(commandId) || !isRecord(entry)
    || typeof entry.id !== 'string' || !entry.id || typeof entry.undoToken !== 'string' || !entry.undoToken
    || entry.tenantId !== scope.tenantId || entry.organizationId !== scope.organizationId
    || !((entry.resourceKind === 'checkout.link' && entry.resourceId === linkId)
      || (entry.parentResourceKind === 'checkout.link' && entry.parentResourceId === linkId))) {
    throw new Error('[internal] Cart template aggregate requires durable undoable child history')
  }
  return { id: entry.id, undoToken: entry.undoToken, commandId }
}

export function readAggregateChildOperations(result: object): CartTemplateChildOperation[] | undefined {
  return childOperations.get(result)
}

export function isAggregateParentWrite(ctx: CommandRuntimeContext): boolean {
  return aggregateParentWrites.has(ctx)
}

export async function saveAggregateLines<TResult extends object>(
  ctx: CommandRuntimeContext,
  rawLines: unknown,
  writeParent: (ctx: CommandRuntimeContext) => Promise<TResult>,
  resolveLinkId: (result: TResult) => string,
  existingLinkId?: string,
): Promise<TResult> {
  if (!ctx.transactionalEm || !ctx.transactionLifetime) {
    throw new Error('[internal] Cart template aggregate requires an owned command transaction')
  }
  const scope = resolveCommandScope(ctx)
  const existingRows = existingLinkId
    ? await loadLiveCartTemplateLines(resolveLinkCommandEm(ctx), existingLinkId, scope)
    : []
  const emptyUnchanged = Array.isArray(rawLines) && rawLines.length === 0 && existingRows.length === 0
  if (!emptyUnchanged) await requireAggregateHistory(ctx)
  const parentCtx = childContext(ctx)
  aggregateParentWrites.add(parentCtx)
  const result = await writeParent(parentCtx)
  if (emptyUnchanged) return result
  const linkId = resolveLinkId(result)
  const link = await lockCheckoutLinkAggregate(ctx, linkId)
  if (!link || link.deletedAt) throw await aggregateConflict()
  const lines: CheckoutLinkCartTemplateLineInput[] = await prepareLinkCartTemplateLines({
    rawLines, target: resolveCartTemplateTarget({}, link), existingRows, container: ctx.container, scope,
  })
  const operations: CartTemplateChildOperation[] = []
  await syncLinkCartTemplateLines({
    commandBus: ctx.container.resolve<CommandBus>('commandBus'),
    ctx: childContext(ctx), linkId, lines, existingRows,
    onCommand(execution, commandId) {
      if (!execution.ambient?.supportsAtomicUndo) {
        throw new Error('[internal] Cart template child does not support atomic undo')
      }
      operations.push(captureChildOperation(execution, commandId, linkId, scope))
    },
  })
  touchCheckoutLinkVersion(link)
  await resolveLinkCommandEm(ctx).flush()
  childOperations.set(result, operations)
  return result
}

async function readChildOperation(ctx: CommandRuntimeContext, operation: CartTemplateChildOperation, linkId: string): Promise<StoredChildOperation> {
  const service = await requireAggregateHistory(ctx)
  const scope = resolveCommandScope(ctx)
  if (!ctx.transactionalEm) throw await aggregateConflict()
  const entry = await service.findForRecovery(operation.id, scope, ctx.transactionalEm)
  if (!entry || !childCommands.has(operation.commandId) || entry.commandId !== operation.commandId
    || entry.tenantId !== scope.tenantId || entry.organizationId !== scope.organizationId
    || !((entry.resourceKind === 'checkout.link' && entry.resourceId === linkId)
      || (entry.parentResourceKind === 'checkout.link' && entry.parentResourceId === linkId))) throw await aggregateConflict()
  return entry
}

export async function assertAggregateReplayVersion(
  ctx: CommandRuntimeContext,
  logEntry: CommandUndoLogEntry,
  snapshot: CheckoutLinkSnapshot,
  operation: 'undo' | 'redo',
): Promise<CheckoutLink> {
  const link = await lockCheckoutLinkAggregate(ctx, snapshot.id)
  if (!link || link.isLocked) throw await aggregateConflict()
  const service = await requireAggregateHistory(ctx)
  const scope = resolveCommandScope(ctx)
  const source = operation === 'redo' && logEntry.id && ctx.transactionalEm
    ? await service.findForRecovery(logEntry.id, scope, ctx.transactionalEm)
    : logEntry
  if (!source || source.tenantId !== scope.tenantId || source.organizationId !== scope.organizationId
    || source.resourceKind !== 'checkout.link' || source.resourceId !== snapshot.id) throw await aggregateConflict()
  const context = isRecord(source.contextJson) ? source.contextJson : {}
  const replayState = context[REPLAY_STATE_KEY]
  const expectedVersion = operation === 'undo'
    ? snapshot.updatedAt
    : isRecord(replayState) ? replayState.updatedAt : null
  if (typeof expectedVersion !== 'string' || link.updatedAt?.toISOString() !== expectedVersion) throw await aggregateConflict()
  const lines = await captureAggregateLines(ctx, link.id)
  const expectedLines = snapshot.cartTemplateLines ?? []
  if (JSON.stringify(lines) !== JSON.stringify(expectedLines)) throw await aggregateConflict()
  return link
}

export async function undoAggregateChildren(ctx: CommandRuntimeContext, linkId: string, operations: CartTemplateChildOperation[]): Promise<void> {
  for (const operation of operations) {
    const entry = await readChildOperation(ctx, operation, linkId)
    if (entry.undoToken !== operation.undoToken || entry.executionState !== 'done') throw await aggregateConflict()
  }
  const commandBus = ctx.container.resolve<CommandBus>('commandBus')
  for (const operation of [...operations].reverse()) await commandBus.undo(operation.undoToken, childContext(ctx))
}

export async function recordAggregateUndoVersion(ctx: CommandRuntimeContext, logEntry: CommandUndoLogEntry, link: CheckoutLink): Promise<void> {
  if (!ctx.transactionalEm || !logEntry.id) throw await aggregateConflict()
  const service = await requireAggregateHistory(ctx)
  touchCheckoutLinkVersion(link)
  await ctx.transactionalEm.flush()
  const context = isRecord(logEntry.contextJson) ? logEntry.contextJson : {}
  if (!await service.updateTransactionalContext({
    id: logEntry.id, ...resolveCommandScope(ctx), context: { ...context, [REPLAY_STATE_KEY]: { updatedAt: link.updatedAt.toISOString() } },
  }, ctx.transactionalEm)) throw await aggregateConflict()
}

export async function redoAggregateChildren<TResult extends object>(
  ctx: CommandRuntimeContext,
  linkId: string,
  operations: CartTemplateChildOperation[],
  result: TResult,
): Promise<TResult> {
  const commandBus = ctx.container.resolve<CommandBus>('commandBus')
  const replayed: CartTemplateChildOperation[] = []
  for (const operation of operations) {
    const entry = await readChildOperation(ctx, operation, linkId)
    if (entry.executionState !== 'undone') throw await aggregateConflict()
    const payload = entry.commandPayload
    const input = isRecord(payload) && '__redoInput' in payload ? payload.__redoInput : payload
    if (!isRecord(input)) throw await aggregateConflict()
    const execution = await commandBus.execute(operation.commandId, { input, ctx: childContext(ctx), redoLogEntry: entry })
    replayed.push(captureChildOperation(execution, operation.commandId, linkId, resolveCommandScope(ctx)))
  }
  childOperations.set(result, replayed)
  return result
}
