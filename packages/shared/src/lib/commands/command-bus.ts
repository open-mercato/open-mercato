import { beforeRecoveryAuthority } from './safe-recovery-readiness'
import { SafeCommandRecovery, type SafeRecoveryInvocation, type SafeRecoveryCore } from './safe-recovery'
import { canonicalizeSafeIntent, SafeCommandPreconditionError, type SafeIdentityV1, type SafeOutcomeV1 } from './safe-recovery-contract'
import { recoveryScopeSchema, type CommandOperationLedger, type CommandRecoveryPurposeKeys, type RecoveryScope } from './safe-recovery-ledger'
import type { SafeRecoveryContracts } from './safe-recovery'
import { randomUUID } from 'crypto'
import type { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import type { ActionLogCreateInput } from '@open-mercato/core/modules/audit_logs/data/validators'
import { commandRegistry } from './registry'
import type {
  BulkImportSuppression,
  CommandExecutionOptions,
  CommandExecuteResult,
  CommandHandler,
  CommandLogBuilderArgs,
  CommandLogMetadata,
  CommandRuntimeContext,
  CommandUndoLogEntry,
} from './types'
import { ambientCommandExecutionMarker, defaultUndoToken } from './types'
import { asValue, type AwilixContainer } from 'awilix'
import type { CommandTransactionDataEngine, DataEngine, QueuedCrudSideEffect } from '@open-mercato/shared/lib/data/engine'
import {
  canonicalizeResourceTag,
  deriveResourceFromCommandId,
  invalidateCrudCache,
  pickFirstIdentifier,
  isCrudCacheDebugEnabled,
} from '@open-mercato/shared/lib/crud/cache'
import { normalizeCustomFieldKey } from '@open-mercato/shared/lib/custom-fields/keys'
import { getAllCommandInterceptorInstances } from './command-interceptor-store'
import {
  runCommandInterceptorsBefore,
  applyCommandInterceptorInput,
  runCommandInterceptorsAfter,
  runCommandInterceptorsBeforeUndo,
  runCommandInterceptorsAfterUndo,
} from './command-interceptor-runner'
import type { CommandInterceptorContext } from './command-interceptor'
import {
  CommandInterceptorError,
  getCommandInterceptorHttpRejection,
  isCommandInterceptorError,
} from './errors'
import { isReadProjectionAlwaysConsistent } from '@open-mercato/shared/lib/data/consistency'
import { createLogger } from '../logger'
import { runWithContainerWritePin } from '../encryption/writeKeyPin'
import { withAtomicFlush } from './flush'
import {
  authorizeCrudFormSectionSinkUndo,
  readCrudFormSectionSinkSnapshots,
  restoreCrudFormSectionSinks,
} from '../crud/form-sections/extension-sinks'
import { getCrudFormSectionManifest } from '../crud/form-sections/manifest'
import { CrudHttpError, forbidden, isCrudHttpError } from '../crud/errors'
import {
  enforceCommandReplayAuthorization,
  type ReplayRbacService,
  type ResolvedReplayScope,
} from './replay-authorization'
import { getAmbientAuditCorrelation } from './auditCorrelationScope'
import {
  getTelemetryRuntime,
  hasTelemetryMetricConsumer,
  recordTelemetryMetric,
  reportTelemetryError,
  withTelemetrySpan,
  type TelemetrySpan,
  type TelemetrySpanAttributes,
} from '../telemetry/runtime'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  getTransactionLifetime,
  beginTransactionLifetime,
  completeTransactionLifetime,
  discardUnknownTransactionLifetime,
  onTransactionLifetimeComplete,
  ownsTransactionLifetime,
  type TransactionLifetime,
  type TransactionOutcome,
} from './transaction-lifetime'
import {
  canAccessOperationScope,
  CommandWriteRecoveryError,
  resolveCommandOperationStore,
  resolveOperationActor,
  resolveOperationLookupScope,
  type CommandOperationFailureStage,
  type CommandOperationRecord,
} from './operation-recovery'

const logger = createLogger('shared').child({ component: 'commands' })

type RedoReplayClaim = {
  complete(): Promise<boolean>
  release(): Promise<boolean>
}

function hasOwnLegacyRedoOverride(service: CommandActionLogService): boolean {
  const proto = Object.getPrototypeOf(service)
  if (!proto || proto === Object.prototype) return false
  let beginOwner: object | null = service
  while (beginOwner && !Object.prototype.hasOwnProperty.call(beginOwner, 'beginRedoReplay')) {
    beginOwner = Object.getPrototypeOf(beginOwner)
  }
  if (!beginOwner) return true
  let cursor: object | null = service
  while (cursor && cursor !== beginOwner) {
    if (
      Object.prototype.hasOwnProperty.call(cursor, 'claimForRedo')
      || Object.prototype.hasOwnProperty.call(cursor, 'releaseRedoClaim')
    ) {
      return true
    }
    cursor = Object.getPrototypeOf(cursor)
  }
  return false
}

const unscopedAuthlessCommandWarnings = new Set<string>()

function readInputTenantId(input: unknown): string | null {
  const record = asRecord(input)
  if (!record) return null
  if (typeof record.tenantId === 'string' && record.tenantId) return record.tenantId
  const entity = asRecord(record.entity)
  return typeof entity?.tenantId === 'string' && entity.tenantId ? entity.tenantId : null
}

function resolveCommandPinTenant<TInput>(commandId: string, options: CommandExecutionOptions<TInput>): string | null {
  const ctx = options.ctx
  if (ctx.tenantId !== undefined) return ctx.tenantId
  const scopedTenantId = ctx.organizationScope?.tenantId ?? null
  if (!ctx.auth && !scopedTenantId && !unscopedAuthlessCommandWarnings.has(commandId)) {
    unscopedAuthlessCommandWarnings.add(commandId)
    logger.warn('Command runs with auth: null and no context tenant; set ctx.tenantId so its write key is pinned', { commandId })
  }
  return scopedTenantId ?? ctx.auth?.tenantId ?? readInputTenantId(options.input)
}

/** Test hook: forget which commands already warned about a missing context tenant. */
export function resetCommandPinWarningsForTests(): void {
  unscopedAuthlessCommandWarnings.clear()
}

const COMMAND_DURATION_METRIC = 'om.command.duration'
const METRIC_FAILURE_LOG_THROTTLE_MS = 30_000
const NOOP_COMMAND_SPAN: TelemetrySpan = { setAttributes() {} }
const STANDARD_COMMAND_ERROR_TYPES = new Set([
  'EvalError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TypeError',
  'URIError',
  'AggregateError',
])

type CommandTelemetryMode = 'execute' | 'redo' | 'undo'
type CommandTelemetryOutcome = 'ok' | 'error'

const metricFailureLoggedAtByCommand = new Map<string, number>()

/** @internal Test hook: clear per-command telemetry warning throttle state. */
export function resetCommandTelemetryWarningsForTests(): void {
  metricFailureLoggedAtByCommand.clear()
}

function logCommandMetricFailure(commandId: string, err: unknown, failedAt: number): void {
  const lastLoggedAt = metricFailureLoggedAtByCommand.get(commandId)
  if (lastLoggedAt !== undefined && failedAt - lastLoggedAt < METRIC_FAILURE_LOG_THROTTLE_MS) return
  metricFailureLoggedAtByCommand.set(commandId, failedAt)
  try {
    logger.warn('Command duration metric recording failed', {
      commandId,
      metric: COMMAND_DURATION_METRIC,
      err,
    })
  } catch {
    // Logging a telemetry failure must never disrupt command execution.
  }
}

function recordCommandDuration(
  commandId: string,
  mode: CommandTelemetryMode,
  outcome: CommandTelemetryOutcome,
  elapsedMs: number,
  finishedAt: number,
): void {
  try {
    recordTelemetryMetric({
      kind: 'histogram',
      name: COMMAND_DURATION_METRIC,
      value: Math.max(0, elapsedMs) / 1000,
      labels: {
        'command.id': commandId,
        'command.mode': mode,
        outcome,
      },
      unit: 's',
    })
  } catch (err) {
    logCommandMetricFailure(commandId, err, finishedAt)
  }
}

function safeSetSpanAttributes(span: TelemetrySpan | undefined, attributes: TelemetrySpanAttributes): void {
  try {
    span?.setAttributes?.(attributes)
  } catch {
    // Span attribute errors must never alter command results or mask thrown errors.
  }
}

function classifyCommandErrorType(err: unknown): string {
  try {
    if (isCrudHttpError(err)) {
      const status = err.status
      return Number.isInteger(status) && status >= 400 && status <= 599
        ? `http_${status}`
        : 'Error'
    }
    if (isCommandInterceptorError(err)) {
      const rejection = getCommandInterceptorHttpRejection(err)
      return rejection ? `http_${rejection.status}` : 'command_interceptor_error'
    }
    if (err instanceof Error) {
      const name = err.name
      return STANDARD_COMMAND_ERROR_TYPES.has(name) ? name : 'Error'
    }
    return 'unknown_error'
  } catch {
    return 'unknown_error'
  }
}

/**
 * Wrap a resolved command in an internal span (`command <commandId>`) and record
 * `om.command.duration` in seconds. Measures the awaited command invocation only —
 * deferred `runPostCommit()` hooks (ambient or joined atomic replay) are excluded
 * and tagged with `command.post_commit = 'deferred'`. Nested commands nest spans
 * naturally, so an outer command's duration includes its awaited child commands.
 */
async function runObservedCommand<T>(
  commandId: string,
  mode: CommandTelemetryMode,
  fn: (span: TelemetrySpan) => Promise<T>,
): Promise<T> {
  const runtime = getTelemetryRuntime()
  const hasMetricConsumer = typeof hasTelemetryMetricConsumer === 'function' && hasTelemetryMetricConsumer()
  if (!runtime && !hasMetricConsumer) return fn(NOOP_COMMAND_SPAN)

  let commandRejected = false
  let commandRejection: unknown

  const run = async (span: TelemetrySpan): Promise<T> => {
    const startedAt = performance.now()
    let outcome: CommandTelemetryOutcome = 'ok'
    try {
      return await fn(span)
    } catch (err) {
      outcome = 'error'
      commandRejected = true
      commandRejection = err
      safeSetSpanAttributes(span, { 'error.type': classifyCommandErrorType(err) })
      throw err
    } finally {
      const finishedAt = performance.now()
      recordCommandDuration(commandId, mode, outcome, finishedAt - startedAt, finishedAt)
    }
  }

  if (!runtime) {
    return run(NOOP_COMMAND_SPAN)
  }

  let command: Promise<T> | undefined
  const runOnce = (span: TelemetrySpan) => {
    if (!command) {
      command = run(span)
      command.catch(() => {})
    }
    return command
  }
  try {
    await withTelemetrySpan(`command ${commandId}`, runOnce, {
      kind: 'internal',
      attributes: {
        'command.id': commandId,
        'command.mode': mode,
      },
    })
  } catch (error) {
    if (!command) {
      reportTelemetryError(error, { module: 'commands', code: 'commands.span_setup_failed' })
    } else if (!commandRejected || !Object.is(error, commandRejection)) {
      reportTelemetryError(error, { module: 'commands', code: 'commands.span_finalization_failed' })
    }
  }
  return command ?? runOnce(NOOP_COMMAND_SPAN)
}

type CommandActionLogService = {
  readonly recoveryTransactionVersion?: '1'
  findForRecovery?(id: string, scope: RecoveryScope, em: EntityManager): Promise<ActionLog | null>
  findByUndoToken(undoToken: string): Promise<ActionLog | null>
  findByOperationId?(operationId: string, scope?: { tenantId?: string | null; organizationId?: string | null }): Promise<ActionLog | null>
  claimForUndo(id: string, transactionalEm?: EntityManager): Promise<boolean>
  releaseUndoClaim(id: string, transactionalEm?: EntityManager): Promise<boolean>
  markUndone(id: string, traceInput?: ActionLogCreateInput, transactionalEm?: EntityManager): Promise<ActionLog | null | void>
  claimForRedo(id: string, transactionalEm?: EntityManager): Promise<boolean>
  releaseRedoClaim?(id: string, transactionalEm?: EntityManager): Promise<boolean>
  beginRedoReplay?(id: string, transactionalEm?: EntityManager): Promise<RedoReplayClaim | null>
  completeRedoReplay?(id: string, transactionalEm?: EntityManager): Promise<boolean>
  markRedone?(id: string): Promise<ActionLog | null | void>
  log(input: ActionLogCreateInput, transactionalEm?: EntityManager): Promise<ActionLog | null>
}

type AtomicReplayTransaction = {
  em: EntityManager
  joinsAmbient: boolean
}

function isInTransaction(em: EntityManager): boolean {
  const probe = (em as { isInTransaction?: () => boolean }).isInTransaction
  return typeof probe === 'function' && probe.call(em)
}

function resolveAtomicReplayTransaction(ctx: CommandRuntimeContext): AtomicReplayTransaction {
  const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager)
  const joinsAmbient = isInTransaction(em)
  if (joinsAmbient && !ownsTransactionLifetime(em, ctx.transactionLifetime)) {
    throw new Error('[internal] Ambient atomic replay requires its outer transaction lifetime owner')
  }
  return { em, joinsAmbient }
}

function bindReplayTransactionContext(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  expectedLifetime?: TransactionLifetime,
): CommandRuntimeContext {
  const transactionLifetime = getTransactionLifetime(em)
  if (!transactionLifetime || (expectedLifetime && transactionLifetime !== expectedLifetime)) {
    throw new Error('[internal] Atomic replay transaction lifetime owner changed before replay')
  }
  return { ...ctx, transactionalEm: em, transactionLifetime }
}

type AmbientCommandTransaction = {
  em: EntityManager
  lifetime: TransactionLifetime
  context: CommandRuntimeContext
  dataEngineScope?: CommandTransactionDataEngine
}

function requireOwnedCommandTransaction(ctx: CommandRuntimeContext): {
  em: EntityManager
  lifetime: TransactionLifetime
} {
  const { transactionalEm, transactionLifetime } = ctx
  if (!transactionalEm || !isInTransaction(transactionalEm) || !ownsTransactionLifetime(transactionalEm, transactionLifetime)) {
    throw new Error('[internal] Ambient command execution requires its active transaction lifetime owner')
  }
  return { em: transactionalEm, lifetime: transactionLifetime }
}

async function bindAmbientCommandTransaction(commandId: string, ctx: CommandRuntimeContext): Promise<AmbientCommandTransaction> {
  const { em, lifetime } = requireOwnedCommandTransaction(ctx)
  const container = ctx.container.createScope()
  try {
    container.register('em', asValue(em))
    let dataEngineScope: CommandTransactionDataEngine | undefined
    if (ctx.container.hasRegistration('dataEngine')) {
      const dataEngine = ctx.container.resolve<DataEngine>('dataEngine')
      dataEngineScope = dataEngine.createCommandTransactionScope?.(em, container)
      if (!dataEngineScope || dataEngineScope.dataEngine === dataEngine) {
        throw new Error('[internal] Ambient command execution requires an isolated data engine scope')
      }
      container.register('dataEngine', asValue(dataEngineScope.dataEngine))
    }
    return { em, lifetime, context: { ...ctx, container }, dataEngineScope }
  } catch (error) {
    await disposeAmbientCommandScope(commandId, container)
    throw error
  }
}

function reportAmbientCompletionFailure(commandId: string, reason: string): void {
  try {
    logger.error('Ambient command completion failed', { commandId, reason })
  } catch {}
  try {
    reportTelemetryError(new Error('[internal] Ambient command completion failed'), {
      module: 'shared', code: 'shared.ambient_command_completion_failed', attributes: { commandId, reason },
    })
  } catch {}
}

async function disposeAmbientCommandScope(commandId: string, container: AwilixContainer): Promise<void> {
  try {
    await container.dispose()
  } catch {
    reportAmbientCompletionFailure(commandId, 'scope_disposal')
  }
}

const SKIPPED_ACTION_LOG_RESOURCE_KINDS = new Set<string>([
  'audit_logs.access',
  'audit_logs.action',
  'dashboards.layout',
  'dashboards.user_widgets',
  'dashboards.role_widgets',
])

function asRecord(input: unknown): Record<string, unknown> | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  return input as Record<string, unknown>
}

function mergeAuditCorrelation(
  baseContext: Record<string, unknown> | null,
  auditCorrelation: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  const incoming = asRecord(auditCorrelation)
  if (!incoming) return null
  const context = baseContext ?? {}
  const existingValue = context.correlation
  const existing = asRecord(existingValue)
  if (existingValue !== undefined && existingValue !== null && !existing) return null
  const merged: Record<string, unknown> = { ...(existing ?? {}) }
  let added = false
  for (const [key, value] of Object.entries(incoming)) {
    if (typeof value !== 'string' || value.length === 0) continue
    if (Object.prototype.hasOwnProperty.call(merged, key)) continue
    merged[key] = value
    added = true
  }
  if (!added) return null
  return { ...context, correlation: merged }
}

/** Command handlers often return domain keys (e.g. warehouseId) without `id`; cache invalidation must still resolve the record. */
function extractPrimaryIdFromCommandResult(result: unknown): string | null {
  const r = asRecord(result)
  if (!r) return null
  const direct = pickFirstIdentifier(r.id, r.entityId, r.recordId)
  if (direct) return direct
  for (const key of [
    'warehouseId',
    'zoneId',
    'locationId',
    'lotId',
    'reservationId',
    'profileId',
    'movementId',
    'balanceId',
  ]) {
    const v = r[key]
    if (typeof v === 'string' && v.trim().length > 0) return v.trim()
  }
  return null
}

function toISOString(value: unknown): string | null {
  if (value instanceof Date) {
    const iso = value.toISOString()
    return Number.isNaN(value.getTime()) ? null : iso
  }
  if (typeof value === 'string') {
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
  }
  return null
}

function deepEqual(a: unknown, b: unknown, seen?: Set<unknown>): boolean {
  if (Object.is(a, b)) return true
  if (a instanceof Date || b instanceof Date) {
    const aIso = toISOString(a)
    const bIso = toISOString(b)
    if (aIso != null && bIso != null) return aIso === bIso
    return false
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false
    return a.every((value, index) => deepEqual(value, b[index], seen))
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    if (!seen) seen = new Set()
    // `seen` is the current path: an object met again on it is a cycle. An object reached twice by
    // different paths (the items of one array held under two keys) is compared like any other.
    if (seen.has(a) || seen.has(b)) return false
    seen.add(a)
    seen.add(b)
    try {
      const aRec = a as Record<string, unknown>
      const bRec = b as Record<string, unknown>
      const keysA = Object.keys(aRec)
      const keysB = Object.keys(bRec)
      if (keysA.length !== keysB.length) return false
      return keysA.every((key) => deepEqual(aRec[key], bRec[key], seen))
    } finally {
      seen.delete(a)
      seen.delete(b)
    }
  }
  return false
}

const CUSTOM_FIELD_CONTAINER_KEYS = new Set(['custom', 'customFields', 'customValues', 'cf'])
const SKIPPED_CHANGE_KEYS = new Set(['updatedAt', 'updated_at'])

function appendCustomFieldChanges(
  changes: Record<string, { from: unknown; to: unknown }>,
  before: unknown,
  after: unknown
): boolean {
  const beforeRec = asRecord(before)
  const afterRec = asRecord(after)
  if (!beforeRec && !afterRec) return false
  const left = beforeRec ?? {}
  const right = afterRec ?? {}
  const keys = new Set([...Object.keys(left), ...Object.keys(right)])
  for (const key of keys) {
    const from = left[key]
    const to = right[key]
    if (!deepEqual(from, to)) {
      changes[normalizeCustomFieldKey(key)] = { from, to }
    }
  }
  return true
}

function buildRecordChanges(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): Record<string, { from: unknown; to: unknown }> {
  return buildRecordChangesDeep(before, after)
}

function buildRecordChangesDeep(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  prefix?: string,
  seen?: Set<unknown>,
): Record<string, { from: unknown; to: unknown }> {
  const changes: Record<string, { from: unknown; to: unknown }> = {}
  if (!seen) seen = new Set()
  if (seen.has(before) || seen.has(after)) return changes
  seen.add(before)
  seen.add(after)
  const keys = new Set([...Object.keys(before), ...Object.keys(after)])
  for (const key of keys) {
    if (SKIPPED_CHANGE_KEYS.has(key)) continue
    if (CUSTOM_FIELD_CONTAINER_KEYS.has(key)) {
      const handled = appendCustomFieldChanges(changes, before[key], after[key])
      if (handled) continue
    }
    const from = before[key]
    const to = after[key]
    const path = prefix ? `${prefix}.${key}` : key
    const fromRec = asRecord(from)
    const toRec = asRecord(to)
    if (fromRec && toRec) {
      const nested = buildRecordChangesDeep(fromRec, toRec, path, seen)
      if (Object.keys(nested).length) {
        Object.assign(changes, nested)
        continue
      }
    }
    if (!deepEqual(from, to)) {
      changes[path] = { from, to }
    }
  }
  return changes
}

function deriveChangesFromSnapshots(
  before: unknown,
  after: unknown,
): Record<string, { from: unknown; to: unknown }> | null {
  const beforeRec = asRecord(before)
  const afterRec = asRecord(after)
  if (!beforeRec || !afterRec) return null
  const changes = buildRecordChanges(beforeRec, afterRec)
  return Object.keys(changes).length ? changes : null
}

function invertRecordedChanges(
  changes: unknown,
): Record<string, { from: unknown; to: unknown }> | null {
  const source = asRecord(changes)
  if (!source) return null
  const inverted: Record<string, { from: unknown; to: unknown }> = {}
  for (const [key, value] of Object.entries(source)) {
    const entry = asRecord(value)
    if (!entry || (!('from' in entry) && !('to' in entry))) continue
    inverted[key] = {
      from: entry.to,
      to: entry.from,
    }
  }
  return Object.keys(inverted).length ? inverted : null
}

function extractAliasList(source: unknown): string[] {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return []
  const record = source as Record<string, unknown>
  const raw = record.cacheAliases
  if (!Array.isArray(raw)) return []
  const aliases = new Set<string>()
  for (const value of raw) {
    if (typeof value !== 'string') continue
    const normalized = canonicalizeResourceTag(value)
    if (normalized) aliases.add(normalized)
  }
  return Array.from(aliases)
}

function recoveryIdentifiers(input: unknown) {
  const record = asRecord(input)
  const entity = asRecord(record?.entity)
  return {
    id: pickFirstIdentifier(record?.id, record?.entityId, record?.recordId, entity?.id),
    organizationId: pickFirstIdentifier(record?.organizationId, entity?.organizationId),
    tenantId: pickFirstIdentifier(record?.tenantId, entity?.tenantId),
  }
}

function operationFromLog(operationId: string, log: ActionLog): CommandOperationRecord {
  const context = asRecord(log.contextJson)
  const recovery = asRecord(context?.operationRecovery)
  const recordedMode = recovery?.mode
  const mode = recordedMode === 'undo' || recordedMode === 'redo' || recordedMode === 'execute'
    ? recordedMode
    : context?.historyAction === 'undo' ? 'undo' : 'execute'
  return {
    operationId,
    commandId: log.commandId,
    mode,
    status: 'completed',
    tenantId: log.tenantId ?? null,
    organizationId: log.organizationId ?? null,
    recoveryActor: recovery ? (typeof recovery.actor === 'string' ? recovery.actor : null) : undefined,
    sourceLogId: pickFirstIdentifier(recovery?.sourceLogId, mode === 'undo' ? context?.sourceLogId : null),
    logEntryId: log.id ?? null,
    logEntry: log,
    cacheInvalidated: true,
    effectsDispatched: true,
    updatedAt: new Date().toISOString(),
  }
}

function canRecoverOperation(record: CommandOperationRecord, ctx: CommandRuntimeContext): boolean {
  if (!canAccessOperationScope(ctx, record)) return false
  const actor = resolveOperationActor(ctx)
  if (record.recoveryActor !== undefined) return actor !== null && record.recoveryActor === actor
  const entry = asRecord(record.logEntry)
  const context = asRecord(entry?.contextJson) ?? record.logMetadata?.context
  if (entry?.onBehalfOfUserId || record.logMetadata?.onBehalfOfUserId || context?.source === 'agent') return false
  const legacyActor = entry?.actorUserId ?? record.logMetadata?.actorUserId
  if (!legacyActor && ctx.systemActor === true && !ctx.auth && !ctx.runAs) {
    return context?.systemActor === 'system:command'
  }
  return Boolean(ctx.auth?.sub && !ctx.runAs && legacyActor === ctx.auth.sub)
}

function operationConflict(): CrudHttpError {
  return new CrudHttpError(409, { error: 'command_operation_conflict', code: 'command_operation_conflict' })
}

export class CommandBus {
  async issueSafeOperation(invocation: SafeRecoveryInvocation): Promise<SafeIdentityV1> {
    await this.assertSafeHost(invocation)
    return this.safeRecovery(invocation.ctx).issue(invocation)
  }

  async inspectSafeOperation(identity: SafeIdentityV1, invocation: SafeRecoveryInvocation) {
    return this.safeRecovery(invocation.ctx).inspect(identity, invocation)
  }

  async reconcileSafeOperation(identity: SafeIdentityV1, invocation: SafeRecoveryInvocation): Promise<SafeOutcomeV1> {
    return this.safeRecovery(invocation.ctx).reconcile(identity, invocation)
  }

  async executeSafeOperation(identity: SafeIdentityV1, invocation: SafeRecoveryInvocation): Promise<SafeOutcomeV1> {
    return this.performSafeOperation(identity, invocation)
  }

  async retrySafeOperation(identity: SafeIdentityV1, invocation: SafeRecoveryInvocation, proofId: string, expectedRevision: string): Promise<SafeOutcomeV1> {
    return this.performSafeOperation(identity, invocation, { proofId, expectedRevision })
  }

  private async performSafeOperation(identity: SafeIdentityV1, invocation: SafeRecoveryInvocation, retry?: { proofId: string; expectedRevision: string }): Promise<SafeOutcomeV1> {
    await this.assertSafeHost(invocation)
    const recovery = this.safeRecovery(invocation.ctx)
    const contract = recovery.contract(invocation)
    const handler = await this.resolveHandler(invocation.commandId)
    const run: SafeRecoveryCore = async ({ operation, prepare, commit, acknowledgeRollback }) => {
      this.assertNoAmbientDomainTransaction(invocation.ctx)
      const input = contract.prepareInput(invocation)
      const options: CommandExecutionOptions<unknown> = { input, ctx: invocation.ctx }
      await this.runWithCommandWritePin(invocation.commandId, options, async () => {
        const executeInScope = async (ctx: CommandRuntimeContext, transaction?: EntityManager) => {
          if (!transaction) this.assertNoAmbientDomainTransaction(ctx)
          const container = ctx.container.createScope()
          const scopedEm = transaction ?? ctx.container.resolve<EntityManager>('em')
          container.register('em', asValue(scopedEm))
          if (ctx.container.hasRegistration('dataEngine')) {
            const engine = ctx.container.resolve<DataEngine>('dataEngine')
            const isolated = engine.createSafeRecoveryScope?.(scopedEm, container)
            if (!isolated || isolated === engine) throw new Error('[internal] Recovery requires isolated captured effects')
            container.register('dataEngine', asValue(isolated))
          }
          try { await executeCore({ ...ctx, container }, transaction) } finally { await disposeAmbientCommandScope(invocation.commandId, container) }
        }
        const executeCore = async (ctx: CommandRuntimeContext, transaction?: EntityManager) => {
          if (transaction) await this.recoveryLedger(ctx).lockForDomain(this.safeScope(ctx), operation, transaction)
          await contract.authorizeMutation({ ...invocation, input, ctx })
          let source: ActionLog | null = null
          let history: CommandActionLogService | null = null
          let mutationInput = input
          if (invocation.mode !== 'execute') {
            history = ctx.container.resolve<CommandActionLogService>('actionLogService')
            if (!transaction || !invocation.sourceLogId || !history.findForRecovery) throw new Error('[internal] Safe replay requires an owned source transaction')
            source = await history.findForRecovery(invocation.sourceLogId, this.safeScope(ctx), transaction)
            if (!source || source.commandId !== invocation.commandId || readCrudFormSectionSinkSnapshots(source).length) throw new Error('[internal] Unsupported recovery replay source')
            if (invocation.mode === 'undo') mutationInput = source.commandPayload
          }
          await prepare(mutationInput, transaction)
          if (ctx.beforeTransactionalWrite) {
            if (!transaction) throw new Error('[internal] Safe transactional guards require an owned transaction')
            await ctx.beforeTransactionalWrite(transaction, mutationInput)
            const expected = canonicalizeSafeIntent(mutationInput)
            ctx = { ...ctx, beforeTransactionalWrite: async (em, finalInput) => {
              if (em !== transaction || canonicalizeSafeIntent(finalInput ?? mutationInput) !== expected) throw new Error('[internal] Command changed guarded input after recovery preparation')
            } }
          }
          const coreOptions = { ...options, input: mutationInput, ctx }
          if (source && history && invocation.mode !== 'execute') {
            await handler.stabilizeReplay?.({ operation: invocation.mode, input: mutationInput, ctx, logEntry: source })
            const preResolvedScope = await this.runReplayTransactionGuard(ctx, invocation.mode, source, transaction)
            await this.enforceReplayAuthorization(handler, invocation.mode, source, ctx, transaction, preResolvedScope)
            await handler.authorizeReplay?.({ operation: invocation.mode, input: mutationInput, ctx, logEntry: source })
            const claimed = invocation.mode === 'undo' ? await history.claimForUndo(source.id, transaction) : await history.claimForRedo(source.id, transaction)
            if (!claimed) throw new Error('[internal] Recovery replay source is already claimed')
          }
          const snapshots = invocation.mode === 'undo' ? {} : await this.prepareSnapshots(handler, coreOptions)
          if (!transaction) this.assertNoAmbientDomainTransaction(ctx)
          let result: unknown
          if (invocation.mode === 'undo' && source && history && handler.undo) {
            await handler.undo({ input: mutationInput, ctx, logEntry: source })
            const trace = this.buildUndoTraceLog(source, ctx)
            await history.markUndone(source.id, trace ? { ...trace, context: { ...asRecord(trace.context), commandRecovery: { identity, attempt: operation.attempt } } } : trace, transaction)
            result = null
          } else {
            result = invocation.mode === 'redo' && source && handler.redo ? await handler.redo({ input: mutationInput, ctx, logEntry: source }) : await handler.execute(mutationInput, ctx)
            const after = await this.captureAfter(handler, coreOptions, result)
            const builtMetadata = await this.buildLog(handler, coreOptions, result, { ...snapshots, after })
            let metadata: CommandLogMetadata | null = builtMetadata ? { ...builtMetadata } : null
            const undoable = this.isUndoable(handler)
            if (undoable && metadata?.replayable !== false) {
              metadata ??= {}
              metadata.undoToken ??= defaultUndoToken()
              metadata.actorUserId ??= ctx.auth?.sub ?? null
            } else if (metadata?.replayable === false) metadata.undoToken = null
            if (after !== undefined && after !== null) {
              metadata ??= {}
              metadata.snapshotAfter ??= after
            }
            if (metadata) metadata.context = { ...asRecord(metadata.context), commandRecovery: { identity, attempt: operation.attempt } }
            await this.persistLog(invocation.commandId, coreOptions, metadata, undoable)
          }
          const engine = ctx.container.hasRegistration('dataEngine') ? ctx.container.resolve<DataEngine>('dataEngine') : null
          if (engine && (!engine.snapshotPendingOrmEntityChanges || !engine.transferPendingOrmEntityChanges)) throw new Error('[internal] Recovery engine cannot transfer effect ownership')
          const pending = engine?.snapshotPendingOrmEntityChanges?.() ?? []
          const stages = contract.materialize({ invocation: { ...invocation, input: mutationInput, ctx }, result, pendingEffects: pending })
          pending.forEach((entry, index) => {
            const covered = stages.filter((stage) => stage.entry === index)
            if (!covered.length || entry.events && !covered.some((stage) => stage.kind === 'domain_event') || entry.indexer && !covered.some((stage) => stage.kind === 'query_index')) throw new Error('[internal] Recovery plan omits captured engine obligations')
          })
          if (!transaction) this.assertNoAmbientDomainTransaction(ctx)
          await commit(result, stages, transaction)
          engine?.transferPendingOrmEntityChanges?.(pending)
        }
        if (invocation.mode === 'execute' ? handler.atomicWrite : handler.atomicReplay) {
          const root = invocation.ctx.container.resolve<EntityManager>('em')
          const transaction = root.fork()
          await transaction.begin()
          const lifetime = beginTransactionLifetime(transaction, { allowCompletionCallbacks: false })
          let commitAttempted = false
          try {
            await executeInScope({ ...invocation.ctx, transactionalEm: transaction, transactionLifetime: lifetime }, transaction)
            await transaction.flush()
            commitAttempted = true
            await transaction.commit()
          } catch (error) {
            let rollbackAcknowledged = false
            try {
              await transaction.rollback()
              rollbackAcknowledged = true
            } catch (rollbackError) {
              try {
                logger.warn('Safe recovery transaction rollback failed', {
                  commandId: invocation.commandId,
                  mode: invocation.mode,
                  namespaceId: identity.namespaceId,
                  operationId: identity.operationId,
                  errorName: rollbackError instanceof Error ? rollbackError.name : typeof rollbackError,
                })
                reportTelemetryError(rollbackError, {
                  module: 'commands',
                  code: 'commands.recovery.transaction_rollback',
                  attributes: {
                    'command.id': invocation.commandId,
                    'command.recovery.stage': 'transaction_rollback',
                  },
                })
              } catch {
                // Diagnostic reporting must never mask the rollback failure or domain error.
              }
            }
            discardUnknownTransactionLifetime(transaction, lifetime)
            if (!commitAttempted && rollbackAcknowledged) await acknowledgeRollback(randomUUID())
            throw error
          }
          await completeTransactionLifetime(transaction, lifetime, 'committed')
        } else {
          await executeInScope(invocation.ctx)
        }
      })
    }
    return retry
      ? recovery.retryProvenRollback(identity, invocation, retry.proofId, retry.expectedRevision, run)
      : recovery.execute(identity, invocation, run)
  }

  private assertNoAmbientDomainTransaction(ctx: CommandRuntimeContext): void {
    if (ctx.transactionLifetime || ctx.transactionalEm) throw new SafeCommandPreconditionError('unsupported_ambient')
    if (!ctx.container.hasRegistration('em')) throw new SafeCommandPreconditionError('unsupported_host')
    const em = ctx.container.resolve<EntityManager>('em')
    if (typeof em.isInTransaction !== 'function') throw new SafeCommandPreconditionError('unsupported_host')
    if (em.isInTransaction() || getTransactionLifetime(em)) throw new SafeCommandPreconditionError('unsupported_ambient')
  }

  private async assertSafeHost(invocation: SafeRecoveryInvocation): Promise<void> {
    if ((invocation.mode === 'execute') !== (invocation.sourceLogId === null)) throw new SafeCommandPreconditionError('unsupported_contract')
    this.assertNoAmbientDomainTransaction(invocation.ctx)
    if (getAllCommandInterceptorInstances().length) throw new SafeCommandPreconditionError('unsupported_contract')
    this.safeScope(invocation.ctx)
    const handler = await this.resolveHandler(invocation.commandId)
    if (getAllCommandInterceptorInstances().length) throw new SafeCommandPreconditionError('unsupported_contract')
    if (invocation.mode !== 'execute') {
      const history = invocation.ctx.container.hasRegistration('actionLogService') ? invocation.ctx.container.resolve<CommandActionLogService>('actionLogService') : null
      if (!handler.atomicReplay || !history?.findForRecovery || history.recoveryTransactionVersion !== '1' || invocation.mode === 'undo' && (!handler.undo || !this.isUndoable(handler))) throw new SafeCommandPreconditionError('unsupported_contract')
    }
    if (invocation.ctx.beforeTransactionalWrite && !(invocation.mode === 'execute' ? handler.atomicWrite : handler.atomicReplay)) throw new SafeCommandPreconditionError('unsupported_contract')
    if (handler.prepareSnapshotInsideTransaction || invocation.ctx.crudFormSectionDeleteMode || invocation.ctx.crudFormSectionTargetVersionRequired) throw new SafeCommandPreconditionError('unsupported_contract')
    const engine = invocation.ctx.container.hasRegistration('dataEngine') ? invocation.ctx.container.resolve<DataEngine>('dataEngine') : null
    if (engine && (!engine.snapshotPendingOrmEntityChanges || !engine.transferPendingOrmEntityChanges || !engine.createSafeRecoveryScope || engine.snapshotPendingOrmEntityChanges().length)) throw new SafeCommandPreconditionError('unsupported_host')
  }

  private safeRecovery(ctx: CommandRuntimeContext): SafeCommandRecovery {
    const ledger = this.recoveryLedger(ctx)
    if (!ctx.container.hasRegistration('commandRecoveryPurposeKeys') || !ctx.container.hasRegistration('commandRecoveryContracts')) throw new SafeCommandPreconditionError('protocol_unready')
    return new SafeCommandRecovery(ledger, ctx.container.resolve<CommandRecoveryPurposeKeys>('commandRecoveryPurposeKeys'), ctx.container.resolve<SafeRecoveryContracts>('commandRecoveryContracts'))
  }

  private recoveryLedger(ctx: CommandRuntimeContext): CommandOperationLedger {
    if (ctx.container.hasRegistration('commandOperationLedger') !== true) throw new SafeCommandPreconditionError('unsupported_host')
    const ledger = ctx.container.resolve<CommandOperationLedger>('commandOperationLedger')
    if (ledger.protocol !== 'command-recovery/v1') throw new SafeCommandPreconditionError('protocol_unready')
    return ledger
  }

  private safeScope(ctx: CommandRuntimeContext): RecoveryScope {
    const tenantId = ctx.auth?.tenantId ?? ctx.tenantId ?? ctx.organizationScope?.tenantId
    if (!tenantId) throw new SafeCommandPreconditionError('unsupported_scope')
    return { tenantId, organizationId: ctx.selectedOrganizationId }
  }

  private async assertLegacyAdmission(commandId: string, mode: 'execute' | 'undo' | 'redo', ctx: CommandRuntimeContext): Promise<void> {
    const ledgerRegistered = ctx.container.hasRegistration('commandOperationLedger')
    if (typeof ledgerRegistered !== 'boolean') throw new SafeCommandPreconditionError('unsupported_host')
    if (!ledgerRegistered) return
    const tenantId = ctx.auth?.tenantId ?? ctx.tenantId ?? ctx.organizationScope?.tenantId
    const organizationId = ctx.selectedOrganizationId
    if (organizationId !== undefined && !recoveryScopeSchema.shape.organizationId.safeParse(organizationId).success) throw new SafeCommandPreconditionError('unsupported_scope')
    const scope = tenantId === undefined || tenantId === null ? null : this.safeScope(ctx)
    await beforeRecoveryAuthority(() => this.recoveryLedger(ctx).assertLegacyWriteAllowed(scope, commandId, mode))
  }

  async lookupOperation(
    operationId: string,
    ctx: CommandRuntimeContext,
  ): Promise<CommandOperationRecord | null> {
    if (!operationId || !operationId.trim()) return null
    const normalizedId = operationId.trim()
    const existing = await this.findOperation(normalizedId, ctx)
    if (existing?.operationId !== normalizedId || !canRecoverOperation(existing, ctx)) return null
    await this.assertLegacyAdmission(existing.commandId, existing.mode, ctx)
    return existing
  }

  private async findOperation(operationId: string, ctx: CommandRuntimeContext): Promise<CommandOperationRecord | null> {
    const existing = await resolveCommandOperationStore(ctx).get(operationId)
    if (existing) return existing
    const scope = resolveOperationLookupScope(ctx)
    if (!scope.tenantId || ctx.organizationScope?.selectionRejected) return null
    let service: CommandActionLogService | null = null
    try {
      service = ctx.container.resolve('actionLogService') as CommandActionLogService
    } catch {
      service = null
    }
    if (service && typeof service.findByOperationId === 'function') {
      const log = await service.findByOperationId(operationId, scope)
      if (log) return operationFromLog(operationId, log)
    }
    return null
  }

  async reconcileOperation<TResult = unknown>(
    operationId: string,
    ctx: CommandRuntimeContext,
  ): Promise<CommandExecuteResult<TResult> | null> {
    const existing = await this.lookupOperation(operationId, ctx)
    return existing ? this.reconcileRecord<TResult>(existing, ctx) : null
  }

  private async reconcileRecord<TResult>(
    existing: CommandOperationRecord,
    ctx: CommandRuntimeContext,
  ): Promise<CommandExecuteResult<TResult> | null> {
    if (existing.status === 'rolled_back' || existing.status === 'pending') {
      return null
    }
    await this.assertLegacyAdmission(existing.commandId, existing.mode, ctx)
    if (existing.status === 'completed') {
      return {
        result: existing.result as TResult,
        logEntry: existing.logEntry ?? null,
        operationId: existing.operationId,
        reconciled: true,
        replaySourceFinalized: existing.mode === 'redo',
      }
    }

    const store = resolveCommandOperationStore(ctx)
    const updated: CommandOperationRecord = { ...existing }
    const handler = await this.resolveHandler<unknown, TResult>(existing.commandId)
    const replayCtx: CommandRuntimeContext = { ...ctx, operationId: existing.operationId }
    const syntheticOptions: CommandExecutionOptions<unknown> = {
      input: existing.input,
      ctx: replayCtx,
      metadata: existing.logMetadata ?? null,
      skipCacheInvalidation: existing.skipCacheInvalidation,
      operationId: existing.operationId,
    }

    if (existing.mode === 'undo') {
      const service = ctx.container.resolve('actionLogService') as CommandActionLogService
      if (existing.status === 'domain_committed' && existing.sourceLogId) {
        const traceLog = existing.logMetadata
          ? {
              tenantId: existing.tenantId ?? undefined,
              organizationId: existing.organizationId ?? undefined,
              actorUserId: existing.logMetadata.actorUserId ?? ctx.auth?.sub ?? undefined,
              commandId: existing.commandId,
              resourceKind: existing.logMetadata.resourceKind ?? undefined,
              resourceId: existing.logMetadata.resourceId ?? undefined,
              context: {
                ...(asRecord(existing.logMetadata.context) ?? {}),
                historyAction: 'undo',
                sourceLogId: existing.sourceLogId,
                sourceCommandId: existing.commandId,
                operationId: existing.operationId,
                operationRecovery: { actor: existing.recoveryActor, mode: existing.mode },
              },
            }
          : undefined
        await service.markUndone(existing.sourceLogId, traceLog as ActionLogCreateInput | undefined)
        updated.status = 'logged'
        updated.failureStage = null
        updated.lastError = null
        updated.updatedAt = new Date().toISOString()
        await store.set(updated)
      }
      if (!updated.cacheInvalidated && !updated.skipCacheInvalidation && updated.logMetadata?.resourceKind) {
        await this.invalidateCacheAfterExecute(existing.commandId, syntheticOptions, existing.result, updated.logMetadata)
        updated.cacheInvalidated = true
      }
      if (!updated.effectsDispatched) {
        await this.replayPendingSideEffects(ctx.container, updated.pendingEffects ?? [], updated.bulkImport)
        updated.effectsDispatched = true
        updated.pendingEffects = []
      }
      updated.status = 'completed'
      updated.failureStage = null
      updated.lastError = null
      updated.updatedAt = new Date().toISOString()
      await store.set(updated)
      return {
        result: updated.result as TResult,
        logEntry: updated.logEntry ?? null,
        operationId: updated.operationId,
        reconciled: true,
        replaySourceFinalized: true,
      }
    }

    if (updated.status === 'domain_committed' && !updated.skipLog) {
      let service: CommandActionLogService | undefined
      try {
        service = ctx.container.resolve('actionLogService') as CommandActionLogService
      } catch {
        // Logging is optional.
      }
      const existingLog = await service?.findByOperationId?.(existing.operationId, {
        tenantId: existing.tenantId,
        organizationId: existing.organizationId,
      })

      if (existingLog) {
        const logged = operationFromLog(existing.operationId, existingLog)
        if (
          !canRecoverOperation(logged, ctx)
          || logged.tenantId !== existing.tenantId
          || logged.organizationId !== existing.organizationId
          || logged.commandId !== existing.commandId
          || logged.mode !== existing.mode
          || (logged.sourceLogId ?? null) !== (existing.sourceLogId ?? null)
        ) throw operationConflict()
        updated.logEntry = existingLog
        updated.logEntryId = existingLog.id ?? null
      } else {
        let mergedMeta = updated.logMetadata ?? null
        if (!mergedMeta || updated.failureStage === 'capture' || updated.failureStage === 'build_log') {
          let afterSnapshot = mergedMeta?.snapshotAfter
          if (afterSnapshot == null) {
            try {
              afterSnapshot = await this.captureAfter(handler, syntheticOptions, existing.result as TResult)
            } catch {
              afterSnapshot = undefined
            }
          }
          try {
            const built = await this.buildLog(handler, syntheticOptions, existing.result as TResult, {
              before: mergedMeta?.snapshotBefore,
              after: afterSnapshot,
            })
            mergedMeta = this.mergeMetadata(mergedMeta, built)
          } catch {
            // keep existing/fallback metadata
          }
          if (afterSnapshot !== undefined && afterSnapshot !== null) {
            mergedMeta = { ...(mergedMeta ?? {}), snapshotAfter: mergedMeta?.snapshotAfter ?? afterSnapshot }
          }
        }
        if (existing.recoveryInputRedacted && mergedMeta?.redoInput === undefined) {
          mergedMeta = { ...mergedMeta, replayable: false, undoToken: null }
        }
        if (mergedMeta) {
          const tenantId = mergedMeta.tenantId ?? existing.tenantId
          const organizationId = mergedMeta.organizationId ?? existing.organizationId
          if (
            !canAccessOperationScope(ctx, { tenantId, organizationId })
            || tenantId !== existing.tenantId
            || (existing.organizationId !== null && organizationId !== existing.organizationId)
          ) throw operationConflict()
          mergedMeta = { ...mergedMeta, tenantId, organizationId }
          updated.organizationId = organizationId
        }
        const undoable = this.isUndoable(handler)
        if (undoable && mergedMeta?.replayable !== false) {
          mergedMeta = mergedMeta ?? {}
          if (!mergedMeta.undoToken) mergedMeta.undoToken = defaultUndoToken()
          if (mergedMeta.actorUserId === undefined) mergedMeta.actorUserId = replayCtx.auth?.sub ?? null
        } else if (mergedMeta?.replayable === false) {
          mergedMeta.undoToken = null
        }
        const persisted = await this.persistLog(existing.commandId, syntheticOptions, mergedMeta, undoable, existing)
        updated.logMetadata = mergedMeta
        updated.logEntry = persisted
        updated.logEntryId = persisted?.id ?? null
      }
      updated.status = 'logged'
      updated.failureStage = null
      updated.lastError = null
      updated.updatedAt = new Date().toISOString()
      await store.set(updated)
    }

    if (existing.mode === 'redo' && existing.sourceLogId) {
      try {
        const service = ctx.container.resolve('actionLogService') as CommandActionLogService
        if (typeof service?.completeRedoReplay === 'function') {
          await service.completeRedoReplay(existing.sourceLogId)
        } else if (typeof service?.markRedone === 'function') {
          await service.markRedone(existing.sourceLogId)
        }
      } catch (settleErr) {
        logger.error('Failed to finalize stranded redo claim during reconciliation', {
          commandId: existing.commandId,
          operationId: existing.operationId,
          sourceLogId: existing.sourceLogId,
          err: settleErr,
        })
        reportTelemetryError(settleErr, { module: 'shared', code: 'shared.redo_reconciliation_failed' })
        throw settleErr
      }
    }

    if (!updated.cacheInvalidated && !updated.skipCacheInvalidation) {
      await this.invalidateCacheAfterExecute(existing.commandId, syntheticOptions, updated.result, updated.logMetadata ?? null)
      updated.cacheInvalidated = true
    }

    if (!updated.effectsDispatched) {
      await this.replayPendingSideEffects(ctx.container, updated.pendingEffects ?? [], updated.bulkImport)
      updated.effectsDispatched = true
      updated.pendingEffects = []
    }

    updated.status = 'completed'
    updated.failureStage = null
    updated.lastError = null
    updated.updatedAt = new Date().toISOString()
    await store.set(updated)

    return {
      result: updated.result as TResult,
      logEntry: updated.logEntry ?? null,
      operationId: updated.operationId,
      reconciled: true,
      replaySourceFinalized: existing.mode === 'redo',
    }
  }

  async execute<TInput = unknown, TResult = unknown>(
    commandId: string,
    options: CommandExecutionOptions<TInput>
  ): Promise<CommandExecuteResult<TResult>> {
    await this.assertLegacyAdmission(commandId, options.redoLogEntry ? 'redo' : 'execute', options.ctx)
    return this.executeAfterAdmission<TInput, TResult>(commandId, options)
  }

  /**
   * Admits a legacy write before opening its owned transaction. The handler must
   * honor transactionalEm and beforeTransactionalWrite, as for ambient execution.
   * This does not opt a caller into the safe recovery protocol.
   */
  async executeInTransaction<TInput = unknown, TResult = unknown>(
    commandId: string,
    options: CommandExecutionOptions<TInput>,
  ): Promise<CommandExecuteResult<TResult>> {
    const rootEm = options.ctx.container.resolve<EntityManager>('em')
    if (options.redoLogEntry || options.ctx.transactionalEm || options.ctx.transactionLifetime || isInTransaction(rootEm)) {
      throw new Error('[internal] Transactional command execution requires an independent write transaction')
    }
    await this.assertLegacyAdmission(commandId, 'execute', options.ctx)
    return this.runWithCommandWritePin(commandId, options, async () => {
      const em = rootEm.fork({ clear: true, useContext: false, keepTransactionContext: false })
      let execution!: CommandExecuteResult<TResult>
      await withAtomicFlush(em, [async () => {
        execution = await this.executeAfterAdmission<TInput, TResult>(commandId, {
          ...options,
          ctx: bindReplayTransactionContext(options.ctx, em),
        })
      }], { transaction: true, label: commandId })
      return execution
    })
  }

  private async executeAfterAdmission<TInput, TResult>(
    commandId: string,
    options: CommandExecutionOptions<TInput>,
  ): Promise<CommandExecuteResult<TResult>> {
    const replayLogEntry = options.redoLogEntry ?? null
    const explicitOperationId = (options.operationId ?? options.ctx.operationId)?.trim()
    const operationId = explicitOperationId || randomUUID()
    const operationStore = resolveCommandOperationStore(options.ctx)
    const operationScope = resolveOperationLookupScope(options.ctx)
    const operation = {
      operationId,
      commandId,
      mode: replayLogEntry ? 'redo' as const : 'execute' as const,
      sourceLogId: replayLogEntry?.id ?? null,
      recoveryActor: resolveOperationActor(options.ctx),
    }
    const ambient = !replayLogEntry && options.ctx.transactionLifetime !== undefined
      ? await bindAmbientCommandTransaction(commandId, options.ctx)
      : null

    if (explicitOperationId && !ambient) {
      const existing = await this.findOperation(operationId, options.ctx)
      if (existing) {
        if (
          existing.operationId !== operationId
          || !canRecoverOperation(existing, options.ctx)
          || existing.commandId !== commandId
          || existing.mode !== operation.mode
          || (existing.sourceLogId ?? null) !== operation.sourceLogId
        ) throw operationConflict()
        const reconciled = await this.reconcileRecord<TResult>(existing, options.ctx)
        if (reconciled) return reconciled
      }
    }

    let finalizeAmbient: (() => Promise<void>) | undefined
    let ambientOutcome: TransactionOutcome | undefined
    if (ambient) {
      onTransactionLifetimeComplete(ambient.em, async (outcome) => {
        const completed = outcome === 'committed' && finalizeAmbient !== undefined
        try {
          if (completed) await finalizeAmbient?.()
        } catch {
          reportAmbientCompletionFailure(commandId, 'post_commit_hook')
        } finally {
          try {
            await ambient.dataEngineScope?.complete(completed ? 'committed' : 'rolled_back', options.ctx.bulkImport)
          } catch {
            reportAmbientCompletionFailure(commandId, 'crud_effects')
          } finally {
            await disposeAmbientCommandScope(commandId, ambient.context.container)
            ambientOutcome = completed ? 'committed' : 'rolled_back'
          }
        }
      })
    }
    const handler = await this.resolveHandler<TInput, TResult>(commandId)
    const mode: CommandTelemetryMode = replayLogEntry ? 'redo' : 'execute'
    return runObservedCommand(commandId, mode, (span) => this.runWithCommandWritePin(commandId, options, async () => {
      if (replayLogEntry && readCrudFormSectionSinkSnapshots(replayLogEntry).length) {
        throw new CrudHttpError(409, { error: 'extension_policy_mismatch', code: 'extension_policy_mismatch' })
      }
      const isAtomicReplay = replayLogEntry !== null && handler.atomicReplay === true
      const isAtomicWrite = replayLogEntry === null && !ambient && handler.atomicWrite === true
      const allInterceptors = getAllCommandInterceptorInstances()
      let interceptorMetadata = new Map<string, Record<string, unknown>>()
      let effectiveOptions: CommandExecutionOptions<TInput> = ambient
        ? { ...options, operationId, ctx: ambient.context }
        : { ...options, operationId, ctx: options.ctx }
      let userFeatures: string[] = []
      const runBeforeExecuteInterceptors = async (baseOptions: CommandExecutionOptions<TInput>) => {
        const resolvedUserFeatures = allInterceptors.length
          ? await this.resolveUserFeaturesForInterceptors(baseOptions.ctx)
          : []
        if (!allInterceptors.length) {
          return {
            effectiveOptions: baseOptions,
            metadata: new Map<string, Record<string, unknown>>(),
            userFeatures: resolvedUserFeatures,
          }
        }
        const interceptorCtx: CommandInterceptorContext = {
          commandId,
          auth: baseOptions.ctx.auth ?? null,
          selectedOrganizationId: baseOptions.ctx.selectedOrganizationId ?? baseOptions.ctx.auth?.orgId ?? null,
          container: baseOptions.ctx.container,
          organizationScope: baseOptions.ctx.organizationScope ?? null,
          request: baseOptions.ctx.request ?? null,
        }
        const beforeResult = await runCommandInterceptorsBefore(
          allInterceptors, commandId, baseOptions.input, interceptorCtx, resolvedUserFeatures,
        )
        if (!beforeResult.ok) {
          const blocked = beforeResult.error!
          throw new CommandInterceptorError(blocked.message, { status: blocked.status, body: blocked.body })
        }
        const preparedInput = applyCommandInterceptorInput(baseOptions.input, beforeResult)
        const preparedOptions = preparedInput !== baseOptions.input
          ? { ...baseOptions, input: preparedInput }
          : baseOptions
        return {
          effectiveOptions: preparedOptions,
          metadata: beforeResult.metadataByInterceptor,
          userFeatures: resolvedUserFeatures,
        }
      }

      if (replayLogEntry && !isAtomicReplay) {
        await this.runReplayTransactionGuard(options.ctx, 'redo', replayLogEntry)
        await this.enforceReplayAuthorization(handler, 'redo', replayLogEntry, options.ctx)
        if (handler.authorizeReplay) {
          await handler.authorizeReplay({
            operation: 'redo',
            input: options.input,
            ctx: options.ctx,
            logEntry: replayLogEntry,
          })
        }
      }

      if (!isAtomicReplay) {
        const prepared = await runBeforeExecuteInterceptors(effectiveOptions)
        effectiveOptions = prepared.effectiveOptions
        interceptorMetadata = prepared.metadata
        userFeatures = prepared.userFeatures
      }

      let domainCommitted = false
      const executeCore = async (coreOptions: CommandExecutionOptions<TInput>) => {
        const snapshots: { before?: unknown } = {}
        let executionOptions = coreOptions
        let finalInput: { value: TInput } | undefined
        if (ambient || (handler.prepareSnapshotInsideTransaction && handler.prepare)) {
          const prepare = handler.prepare
          const originalCtx = coreOptions.ctx
          const originalBeforeTransactionalWrite = originalCtx.beforeTransactionalWrite
          let prepared = false
          let transactionalCtx: CommandRuntimeContext
          transactionalCtx = {
            ...originalCtx,
            beforeTransactionalWrite: async (em, input) => {
              if (ambient) {
                finalInput = undefined
                if (em !== ambient.em || !isInTransaction(em) || !ownsTransactionLifetime(em, ambient.lifetime) || input === undefined) {
                  throw new Error('[internal] Ambient command write requires final input and the owned transaction')
                }
              }
              await originalBeforeTransactionalWrite?.(em, input)
              if (!prepared && prepare) {
                Object.assign(snapshots, await prepare(
                  ambient ? input as TInput : coreOptions.input,
                  { ...transactionalCtx, transactionalEm: em },
                ) ?? {})
                prepared = true
              }
              if (ambient) finalInput = { value: input as TInput }
            },
          }
          executionOptions = { ...coreOptions, ctx: transactionalCtx }
        } else {
          Object.assign(snapshots, await this.prepareSnapshots(handler, coreOptions))
        }
        const sourceLog = executionOptions.redoLogEntry ?? null
        const result =
          sourceLog && typeof handler.redo === 'function'
            ? await handler.redo({ input: executionOptions.input, ctx: executionOptions.ctx, logEntry: sourceLog })
            : await handler.execute(executionOptions.input, executionOptions.ctx)
        domainCommitted = true
        if (ambient) {
          if (!finalInput || !isInTransaction(ambient.em) || !ownsTransactionLifetime(ambient.em, ambient.lifetime)) {
            throw new Error('[internal] Ambient command returned without checking its final transactional input')
          }
          executionOptions = { ...executionOptions, input: finalInput.value }
        }
        effectiveOptions = executionOptions

        const recordStandaloneFailure = async (
          stage: CommandOperationFailureStage,
          err: unknown,
          partialMeta: CommandLogMetadata | null,
          afterSnapshot?: unknown,
        ): Promise<never> => {
          const drainedEffects = this.drainPendingSideEffects(executionOptions.ctx.container)
          const fallbackMeta = this.buildRecoveryLogMetadata(executionOptions, partialMeta, result, drainedEffects)
          const recoveryInputRedacted = stage !== 'persist_log' && fallbackMeta.redoInput === undefined
          const recoveryInput = recoveryInputRedacted || fallbackMeta.replayable === false
            ? recoveryIdentifiers(executionOptions.input)
            : fallbackMeta.redoInput !== undefined ? fallbackMeta.redoInput : executionOptions.input
          let cacheInvalidated = false
          if (!executionOptions.skipCacheInvalidation) {
            try {
              await this.invalidateCacheAfterExecute(commandId, executionOptions, result, fallbackMeta)
              cacheInvalidated = true
            } catch {
              cacheInvalidated = false
            }
          }
          await operationStore.set({
            ...operation,
            status: 'domain_committed',
            tenantId: fallbackMeta.tenantId ?? operationScope.tenantId,
            organizationId: fallbackMeta.organizationId ?? operationScope.organizationId,
            result,
            logEntryId: null,
            logEntry: null,
            logMetadata: {
              ...fallbackMeta,
              snapshotBefore: fallbackMeta.snapshotBefore ?? snapshots.before,
              snapshotAfter: fallbackMeta.snapshotAfter ?? afterSnapshot,
            },
            input: recoveryInput,
            recoveryInputRedacted,
            pendingEffects: drainedEffects,
            cacheInvalidated,
            effectsDispatched: false,
            skipLog: Boolean(fallbackMeta.skipLog),
            skipCacheInvalidation: Boolean(executionOptions.skipCacheInvalidation),
            bulkImport: executionOptions.ctx.bulkImport,
            failureStage: stage,
            lastError: err instanceof Error ? err.message : String(err),
            updatedAt: new Date().toISOString(),
          })
          throw new CommandWriteRecoveryError({
            operationId,
            commandId,
            mode: replayLogEntry ? 'redo' : 'execute',
            stage,
            sourceLogId: replayLogEntry?.id ?? null,
            cause: err,
          })
        }

        const isTransactionalCore = Boolean(ambient || isAtomicReplay || isAtomicWrite)
        let afterSnapshot: unknown
        try {
          afterSnapshot = await this.captureAfter(handler, executionOptions, result)
        } catch (err) {
          if (!isTransactionalCore) {
            return await recordStandaloneFailure('capture', err, executionOptions.metadata ?? null)
          }
          throw err
        }

        const snapshotsWithAfter = { ...snapshots, after: afterSnapshot }
        let logMeta: CommandLogMetadata | null
        try {
          logMeta = await this.buildLog(handler, executionOptions, result, snapshotsWithAfter)
        } catch (err) {
          if (!isTransactionalCore) {
            return await recordStandaloneFailure('build_log', err, executionOptions.metadata ?? null, afterSnapshot)
          }
          throw err
        }
        let mergedMeta = this.mergeMetadata(executionOptions.metadata, logMeta)
        // Interceptors opt into audit-log enrichment with a reserved `logContext` key rather
        // than the generic `context` one, so the metadata an interceptor already passes to its
        // own afterExecute hook is never silently promoted into audit storage.
        // Map iteration order is interceptor priority order (see collectMatching), so a
        // later-priority interceptor overrides an earlier one on key collisions.
        let interceptorContextMerged: Record<string, unknown> = {}
        for (const meta of interceptorMetadata.values()) {
          const logContextRecord = asRecord(asRecord(meta)?.logContext)
          if (!logContextRecord) continue
          interceptorContextMerged = {
            ...interceptorContextMerged,
            ...logContextRecord,
          }
        }
        const baseContext = asRecord(executionOptions.metadata?.context) ?? {}
        const logMetaContext = asRecord(logMeta?.context) ?? {}
        if (Object.keys(interceptorContextMerged).length > 0 || Object.keys(baseContext).length > 0 || Object.keys(logMetaContext).length > 0) {
          mergedMeta = mergedMeta ?? {}
          mergedMeta.context = {
            ...baseContext,
            ...interceptorContextMerged,
            ...logMetaContext,
          }
        }
        const undoable = this.isUndoable(handler)
        if (undoable && mergedMeta?.replayable !== false) {
          mergedMeta = mergedMeta ?? {}
          if (!mergedMeta.undoToken) mergedMeta.undoToken = defaultUndoToken()
          if (mergedMeta.actorUserId === undefined) mergedMeta.actorUserId = executionOptions.ctx.auth?.sub ?? null
        } else if (mergedMeta?.replayable === false) {
          mergedMeta.undoToken = null
        }
        if (afterSnapshot !== undefined && afterSnapshot !== null) {
          if (!mergedMeta) {
            mergedMeta = { snapshotAfter: afterSnapshot }
          } else if (!mergedMeta.snapshotAfter) {
            mergedMeta.snapshotAfter = afterSnapshot
          }
        }
        if (snapshots.before) {
          if (!mergedMeta) {
            mergedMeta = { snapshotBefore: snapshots.before }
          } else if (!mergedMeta.snapshotBefore) {
            mergedMeta.snapshotBefore = snapshots.before
          }
        }
        if (mergedMeta?.snapshotBefore !== undefined && mergedMeta?.snapshotAfter !== undefined) {
          const currentChanges = mergedMeta.changes
          const shouldInfer =
            currentChanges === undefined ||
            currentChanges === null ||
            (typeof currentChanges === 'object' && !Array.isArray(currentChanges) && Object.keys(currentChanges).length === 0)
          if (shouldInfer) {
            const inferred = deriveChangesFromSnapshots(mergedMeta.snapshotBefore, mergedMeta.snapshotAfter)
            if (inferred) mergedMeta.changes = inferred
          }
        }
        let logEntry: ActionLog | null
        try {
          logEntry = await this.persistLog(commandId, executionOptions, mergedMeta, undoable)
        } catch (err) {
          if (!isTransactionalCore) {
            return await recordStandaloneFailure('persist_log', err, mergedMeta)
          }
          throw err
        }
        return { result, mergedMeta, logEntry }
      }

      let replaySourceFinalized = false
      let coreResult: Awaited<ReturnType<typeof executeCore>>
      const atomicSourceLog = options.redoLogEntry ?? null
      let ambientReplay: AtomicReplayTransaction | null = null
      let replayTransactionLifetime: TransactionLifetime | null = null
      if (atomicSourceLog && isAtomicReplay) {
        ambientReplay = resolveAtomicReplayTransaction(options.ctx)
        const replayEm = ambientReplay.em
        await withAtomicFlush(replayEm, [async () => {
          const replayCtx = bindReplayTransactionContext(
            options.ctx,
            replayEm,
            ambientReplay?.joinsAmbient ? options.ctx.transactionLifetime : undefined,
          )
          replayTransactionLifetime = replayCtx.transactionLifetime ?? null
          const transactionalBaseOptions: CommandExecutionOptions<TInput> = {
            ...options,
            ctx: replayCtx,
          }
          if (!atomicSourceLog.id) throw new Error('[internal] Atomic redo source log id is required')
          if (handler.stabilizeReplay) {
            await handler.stabilizeReplay({
              operation: 'redo',
              input: transactionalBaseOptions.input,
              ctx: transactionalBaseOptions.ctx,
              logEntry: atomicSourceLog,
            })
          }
          const preResolvedScope = await this.runReplayTransactionGuard(
            transactionalBaseOptions.ctx,
            'redo',
            atomicSourceLog,
            replayEm,
          )
          await this.enforceReplayAuthorization(handler, 'redo', atomicSourceLog, transactionalBaseOptions.ctx, replayEm, preResolvedScope)
          const prepared = await runBeforeExecuteInterceptors(transactionalBaseOptions)
          effectiveOptions = prepared.effectiveOptions
          interceptorMetadata = prepared.metadata
          userFeatures = prepared.userFeatures
          if (handler.authorizeReplay) {
            await handler.authorizeReplay({
              operation: 'redo',
              input: effectiveOptions.input,
              ctx: effectiveOptions.ctx,
              logEntry: atomicSourceLog,
            })
          }
          const service = effectiveOptions.ctx.container.resolve('actionLogService') as CommandActionLogService
          const claimed = await service.claimForRedo(atomicSourceLog.id, replayEm)
          if (!claimed) throw new Error('[internal] Redo source already consumed')
          coreResult = await executeCore(effectiveOptions)
        }], { transaction: true, label: `${commandId}.redo` })
        replaySourceFinalized = !ambientReplay.joinsAmbient
      } else if (replayLogEntry?.id) {
        const redoClaim = await this.claimRedoSource(effectiveOptions.ctx, commandId, replayLogEntry.id)
        try {
          coreResult = await executeCore(effectiveOptions)
        } catch (err) {
          if (!domainCommitted) {
            await redoClaim?.release()
            this.drainPendingSideEffects(effectiveOptions.ctx.container)
            await operationStore.set({
              ...operation,
              status: 'rolled_back',
              ...operationScope,
              updatedAt: new Date().toISOString(),
            })
          }
          throw err
        }
        if (redoClaim) {
          let settled = false
          let settleErr: unknown = null
          try {
            settled = await redoClaim.complete()
          } catch (err) {
            settleErr = err
          }
          if (!settled) {
            const failure = settleErr ?? new Error('[internal] Redo source claim could not be finalized')
            const drainedEffects = this.drainPendingSideEffects(effectiveOptions.ctx.container)
            await operationStore.set({
              operationId,
              commandId,
              mode: 'redo',
              status: 'logged',
              tenantId: coreResult.mergedMeta?.tenantId ?? effectiveOptions.ctx.auth?.tenantId ?? effectiveOptions.ctx.tenantId ?? null,
              organizationId: coreResult.mergedMeta?.organizationId ?? effectiveOptions.ctx.selectedOrganizationId ?? effectiveOptions.ctx.auth?.orgId ?? null,
              sourceLogId: replayLogEntry.id,
              result: coreResult.result,
              logEntryId: coreResult.logEntry?.id ?? null,
              logEntry: coreResult.logEntry,
              logMetadata: coreResult.mergedMeta,
              input: recoveryIdentifiers(effectiveOptions.input),
              pendingEffects: drainedEffects,
              cacheInvalidated: false,
              effectsDispatched: false,
              skipLog: Boolean(coreResult.mergedMeta?.skipLog),
              skipCacheInvalidation: Boolean(effectiveOptions.skipCacheInvalidation),
              bulkImport: effectiveOptions.ctx.bulkImport,
              failureStage: 'post_commit',
              lastError: failure instanceof Error ? failure.message : String(failure),
              updatedAt: new Date().toISOString(),
            })
            throw new CommandWriteRecoveryError({
              operationId,
              commandId,
              mode: 'redo',
              stage: 'post_commit',
              sourceLogId: replayLogEntry.id,
              cause: failure,
            })
          }
        }
        replaySourceFinalized = redoClaim !== null
      } else if (isAtomicWrite) {
        const rootEm = effectiveOptions.ctx.transactionalEm ?? (effectiveOptions.ctx.container.resolve('em') as EntityManager)
        const txEm = isInTransaction(rootEm) ? rootEm : (typeof rootEm.fork === 'function' ? rootEm.fork() : rootEm)
        try {
          await withAtomicFlush(txEm, [async () => {
            const txCtx = bindReplayTransactionContext(effectiveOptions.ctx, txEm)
            coreResult = await executeCore({ ...effectiveOptions, ctx: txCtx })
          }], { transaction: true, label: commandId })
        } catch (err) {
          this.drainPendingSideEffects(effectiveOptions.ctx.container)
          await operationStore.set({
            ...operation,
            status: 'rolled_back',
            ...operationScope,
            updatedAt: new Date().toISOString(),
          })
          throw err
        }
      } else {
        try {
          coreResult = await executeCore(effectiveOptions)
        } catch (err) {
          if (!domainCommitted) {
            this.drainPendingSideEffects(effectiveOptions.ctx.container)
            await operationStore.set({
              ...operation,
              status: 'rolled_back',
              ...operationScope,
              updatedAt: new Date().toISOString(),
            })
          }
          throw err
        }
      }
      const { result, mergedMeta, logEntry } = coreResult!

      const runPostCommit = async () => {
        let finalResult = result
        if (allInterceptors.length) {
          const interceptorCtx: CommandInterceptorContext = {
            commandId,
            auth: effectiveOptions.ctx.auth ?? null,
            selectedOrganizationId: effectiveOptions.ctx.selectedOrganizationId ?? effectiveOptions.ctx.auth?.orgId ?? null,
            container: effectiveOptions.ctx.container,
            organizationScope: effectiveOptions.ctx.organizationScope ?? null,
            request: effectiveOptions.ctx.request ?? null,
          }
          const afterResult = await runCommandInterceptorsAfter(
            allInterceptors, commandId, effectiveOptions.input, result, interceptorCtx,
            userFeatures, interceptorMetadata,
            ambient ? () => reportAmbientCompletionFailure(commandId, 'after_execute_interceptor') : undefined,
          )
          if (afterResult.modifiedResult && typeof result === 'object' && result) {
            finalResult = { ...(result as object), ...afterResult.modifiedResult } as Awaited<TResult>
          }
        }

        if (!effectiveOptions.skipCacheInvalidation) {
          await this.invalidateCacheAfterExecute(commandId, effectiveOptions, ambient ? result : finalResult, mergedMeta)
        }
        // Bulk-import backfills defer heavy per-record side effects: the ctx flags are read here and
        // threaded as a local into the flush (never stored on the shared dataEngine), so a concurrent
        // command with different flags can't observe them. Reindex is restored by the caller's
        // end-of-run `query_index rebuild`. Mirrors `skipCacheInvalidation` above.
        if (!ambient) await this.flushCrudSideEffects(effectiveOptions.ctx.container, effectiveOptions.ctx.bulkImport)
        return finalResult
      }

      const executionResult: CommandExecuteResult<TResult> = {
        result,
        logEntry,
        operationId,
        replaySourceFinalized,
      }
      if (ambient) {
        executionResult.ambient = Object.freeze({
          [ambientCommandExecutionMarker]: true as const,
          tentativeResult: result,
          logEntry,
          ...(handler.atomicReplay === true && handler.undo && this.isUndoable(handler)
            ? { supportsAtomicUndo: true as const }
            : {}),
          finalizedResult() {
            if (ambientOutcome !== 'committed') {
              throw new Error('[internal] Ambient command has no committed result')
            }
            return executionResult.result
          },
        })
        finalizeAmbient = async () => {
          executionResult.result = await runPostCommit()
        }
        safeSetSpanAttributes(span, { 'command.post_commit': 'deferred' })
        return executionResult
      }
      if (ambientReplay?.joinsAmbient) {
        if (!replayTransactionLifetime || !ownsTransactionLifetime(ambientReplay.em, replayTransactionLifetime)) {
          throw new Error('[internal] Ambient atomic replay lost its outer transaction lifetime owner')
        }
        onTransactionLifetimeComplete(ambientReplay.em, async (outcome) => {
          if (outcome !== 'committed') return
          executionResult.result = await runPostCommit()
          executionResult.replaySourceFinalized = true
        })
        safeSetSpanAttributes(span, { 'command.post_commit': 'deferred' })
        return executionResult
      }

      try {
        executionResult.result = await runPostCommit()
      } catch (err) {
        const drainedEffects = this.drainPendingSideEffects(effectiveOptions.ctx.container)
        await operationStore.set({
          ...operation,
          status: 'logged',
          tenantId: mergedMeta?.tenantId ?? operationScope.tenantId,
          organizationId: mergedMeta?.organizationId ?? operationScope.organizationId,
          result,
          logEntryId: logEntry?.id ?? null,
          logEntry,
          logMetadata: mergedMeta,
          input: recoveryIdentifiers(effectiveOptions.input),
          pendingEffects: drainedEffects,
          cacheInvalidated: false,
          effectsDispatched: false,
          skipLog: Boolean(mergedMeta?.skipLog),
          skipCacheInvalidation: Boolean(effectiveOptions.skipCacheInvalidation),
          bulkImport: effectiveOptions.ctx.bulkImport,
          failureStage: 'post_commit',
          lastError: err instanceof Error ? err.message : String(err),
          updatedAt: new Date().toISOString(),
        })
        throw new CommandWriteRecoveryError({
          operationId,
          commandId,
          mode: replayLogEntry ? 'redo' : 'execute',
          stage: 'post_commit',
          sourceLogId: replayLogEntry?.id ?? null,
          cause: err,
        })
      }
      await operationStore.set({
        ...operation,
        status: 'completed',
        tenantId: mergedMeta?.tenantId ?? operationScope.tenantId,
        organizationId: mergedMeta?.organizationId ?? operationScope.organizationId,
        result: executionResult.result,
        logEntryId: logEntry?.id ?? null,
        logEntry,
        logMetadata: mergedMeta,
        cacheInvalidated: true,
        effectsDispatched: true,
        skipLog: Boolean(mergedMeta?.skipLog),
        skipCacheInvalidation: Boolean(effectiveOptions.skipCacheInvalidation),
        bulkImport: effectiveOptions.ctx.bulkImport,
        failureStage: null,
        lastError: null,
        updatedAt: new Date().toISOString(),
      })
      return executionResult
    }))
  }

  async undo(undoToken: string, ctx: CommandRuntimeContext): Promise<void> {
    const service = (ctx.container.resolve('actionLogService') as CommandActionLogService)
    const log = await service.findByUndoToken(undoToken)
    if (!log) throw new Error('Undo token expired or not found')
    await this.assertLegacyAdmission(log.commandId, 'undo', ctx)
    const handler = await this.resolveHandler(log.commandId)
    return runObservedCommand(log.commandId, 'undo', async (span) => {
      if (!handler.undo || this.isUndoable(handler) === false) {
        throw new Error(`Command ${log.commandId} is not undoable`)
      }
      return runWithContainerWritePin(ctx.container, this.resolveUndoPinTenant(log.tenantId, ctx), async () => {

      const isAtomicReplay = handler.atomicReplay === true
      const sinkSnapshots = readCrudFormSectionSinkSnapshots(log)
      const sinkAuth = ctx.auth
      const sinkTenant = log.tenantId
      const sinkOrganization = log.organizationId ?? null
      if (sinkSnapshots.length) {
        const organizationScope = ctx.organizationScope
        const selectedId = organizationScope ? organizationScope.selectedId : ctx.selectedOrganizationId ?? sinkAuth?.orgId
        const restrictions = [ctx.organizationIds, organizationScope?.filterIds, organizationScope?.allowedIds]
          .filter((ids): ids is string[] => Array.isArray(ids))
        const scopedOrganization = restrictions.length
          ? restrictions.every((ids) => ids.length && (sinkOrganization === null || ids.includes(sinkOrganization)))
          : (organizationScope && selectedId === null) || sinkOrganization === selectedId
        if (!isAtomicReplay || !sinkAuth || !sinkTenant || sinkAuth.tenantId !== sinkTenant || !scopedOrganization
            || (organizationScope && (organizationScope.tenantId !== sinkTenant || organizationScope.selectionRejected))) {
          throw new CrudHttpError(409, { error: 'extension_policy_mismatch', code: 'extension_policy_mismatch' })
        }
      }
      const allInterceptors = getAllCommandInterceptorInstances()
      let undoInterceptorMetadata = new Map<string, Record<string, unknown>>()
      let userFeatures: string[] = []
      const runBeforeUndoInterceptors = async (replayCtx: CommandRuntimeContext) => {
        const resolvedUserFeatures = allInterceptors.length
          ? await this.resolveUserFeaturesForInterceptors(replayCtx)
          : []
        if (!allInterceptors.length) {
          return {
            metadata: new Map<string, Record<string, unknown>>(),
            userFeatures: resolvedUserFeatures,
          }
        }
        const undoCtx = { input: log.commandPayload, logEntry: log, undoToken }
        const interceptorCtx: CommandInterceptorContext = {
          commandId: log.commandId,
          auth: replayCtx.auth ?? null,
          selectedOrganizationId: replayCtx.selectedOrganizationId ?? replayCtx.auth?.orgId ?? null,
          container: replayCtx.container,
          organizationScope: replayCtx.organizationScope ?? null,
          request: replayCtx.request ?? null,
        }
        const beforeResult = await runCommandInterceptorsBeforeUndo(
          allInterceptors, log.commandId, undoCtx, interceptorCtx, resolvedUserFeatures,
        )
        if (!beforeResult.ok) {
          const blocked = beforeResult.error!
          throw new CommandInterceptorError(blocked.message, { status: blocked.status, body: blocked.body })
        }
        return {
          metadata: beforeResult.metadataByInterceptor,
          userFeatures: resolvedUserFeatures,
        }
      }

      if (!isAtomicReplay) {
        await this.runReplayTransactionGuard(ctx, 'undo', log)
        await this.enforceReplayAuthorization(handler, 'undo', log, ctx)
        if (handler.authorizeReplay) {
          await handler.authorizeReplay({
            operation: 'undo',
            input: log.commandPayload as Parameters<NonNullable<typeof handler.authorizeReplay>>[0]['input'],
            ctx,
            logEntry: log,
          })
        }
      }

      const claimUndo = async (replayEm?: EntityManager) => {
        // Two contenders can both pass the initial lookup; only the compare-and-set
        // below may proceed. On the atomic path this state is still uncommitted and
        // rolls back with every handler/log write if anything later fails.
        const claimed = replayEm
          ? await service.claimForUndo(log.id, replayEm)
          : await service.claimForUndo(log.id)
        if (!claimed) throw new Error('[internal] Undo token already consumed')
      }
      const undoOperationId = ctx.operationId && ctx.operationId.trim().length > 0
        ? ctx.operationId.trim()
        : randomUUID()
      const undoOperationStore = resolveCommandOperationStore(ctx)
      let undoDomainCommitted = false
      const finishUndo = async (
        replayCtx: CommandRuntimeContext,
        replayEm?: EntityManager,
        sinkUndo?: Parameters<typeof restoreCrudFormSectionSinks>,
      ) => {
        await handler.undo!({
          input: log.commandPayload as Parameters<NonNullable<typeof handler.undo>>[0]['input'],
          ctx: { ...replayCtx, operationId: undoOperationId },
          logEntry: log,
        })
        if (sinkUndo) await restoreCrudFormSectionSinks(...sinkUndo)
        undoDomainCommitted = true
        const traceLog = this.buildUndoTraceLog(log, { ...replayCtx, operationId: undoOperationId })
        if (replayEm) {
          await service.markUndone(log.id, traceLog, replayEm)
        } else {
          await service.markUndone(log.id, traceLog)
        }
      }

      let ambientReplay: AtomicReplayTransaction | null = null
      let replayTransactionLifetime: TransactionLifetime | null = null
      if (isAtomicReplay) {
        ambientReplay = resolveAtomicReplayTransaction(ctx)
        const replayEm = ambientReplay.em
        await withAtomicFlush(replayEm, [async () => {
          const replayCtx = bindReplayTransactionContext(
            ctx,
            replayEm,
            ambientReplay?.joinsAmbient ? ctx.transactionLifetime : undefined,
          )
          replayTransactionLifetime = replayCtx.transactionLifetime ?? null
          if (handler.stabilizeReplay) {
            await handler.stabilizeReplay({
              operation: 'undo',
              input: log.commandPayload as Parameters<NonNullable<typeof handler.stabilizeReplay>>[0]['input'],
              ctx: replayCtx,
              logEntry: log,
            })
          }
          const preResolvedScope = await this.runReplayTransactionGuard(replayCtx, 'undo', log, replayEm)
          await this.enforceReplayAuthorization(handler, 'undo', log, replayCtx, replayEm, preResolvedScope)
          const prepared = await runBeforeUndoInterceptors(replayCtx)
          undoInterceptorMetadata = prepared.metadata
          userFeatures = prepared.userFeatures
          if (handler.authorizeReplay) {
            await handler.authorizeReplay({
              operation: 'undo',
              input: log.commandPayload as Parameters<NonNullable<typeof handler.authorizeReplay>>[0]['input'],
              ctx: replayCtx,
              logEntry: log,
            })
          }
          let sinkUndo: Parameters<typeof restoreCrudFormSectionSinks> | undefined
          if (sinkSnapshots.length && sinkTenant && sinkAuth) {
            const context = {
              auth: sinkAuth, scope: { tenantId: sinkTenant, organizationId: sinkOrganization },
              em: replayEm, container: replayCtx.container,
            }
            const work = await authorizeCrudFormSectionSinkUndo({
              snapshots: sinkSnapshots, context, commandId: log.commandId, manifest: getCrudFormSectionManifest(),
            })
            sinkUndo = [work, context]
          }
          await claimUndo(replayEm)
          await finishUndo(replayCtx, replayEm, sinkUndo)
        }], {
          transaction: true,
          label: `${log.commandId}.undo`,
        })
      } else {
        let undoClaimed = false
        try {
          // Preserve the established non-atomic lifecycle exactly: authorization,
          // source claim, before-undo interceptors, handler, then finalization.
          await claimUndo()
          undoClaimed = true
          const prepared = await runBeforeUndoInterceptors(ctx)
          undoInterceptorMetadata = prepared.metadata
          userFeatures = prepared.userFeatures
          await finishUndo(ctx)
        } catch (err) {
          if (undoDomainCommitted) {
            // Domain undo already committed: do NOT reopen the undo claim back to `done`.
            // Drain pending marks into the recovery store and expose an explicit
            // reconciliation outcome so the trace log and side effects can be finalized
            // without duplicating the undo mutation.
            const drainedEffects = this.drainPendingSideEffects(ctx.container)
            let cacheInvalidated = false
            try {
              await this.invalidateCacheAfterUndo(log, ctx)
              cacheInvalidated = true
            } catch {
              cacheInvalidated = false
            }
            await undoOperationStore.set({
              operationId: undoOperationId,
              commandId: log.commandId,
              mode: 'undo',
              status: 'domain_committed',
              tenantId: log.tenantId ?? resolveOperationLookupScope(ctx).tenantId,
              organizationId: log.organizationId ?? resolveOperationLookupScope(ctx).organizationId,
              recoveryActor: resolveOperationActor(ctx),
              sourceLogId: log.id,
              logMetadata: {
                resourceKind: log.resourceKind ?? null,
                resourceId: log.resourceId ?? null,
                tenantId: log.tenantId ?? null,
                organizationId: log.organizationId ?? null,
                context: asRecord(log.contextJson) ?? null,
              },
              pendingEffects: drainedEffects,
              cacheInvalidated,
              effectsDispatched: false,
              failureStage: 'mark_undone',
              lastError: err instanceof Error ? err.message : String(err),
              updatedAt: new Date().toISOString(),
            })
            throw new CommandWriteRecoveryError({
              operationId: undoOperationId,
              commandId: log.commandId,
              mode: 'undo',
              stage: 'mark_undone',
              sourceLogId: log.id,
              cause: err,
            })
          }
          // Failure happened before domain mutation committed: safe to release claim.
          if (undoClaimed) {
            await service.releaseUndoClaim(log.id).catch((releaseErr: unknown) => {
              logger.error('Failed to release undo claim', { commandId: log.commandId, logId: log.id, err: releaseErr })
              getTelemetryRuntime()?.reportError(releaseErr, {
                module: 'shared',
                code: 'shared.undo_claim_release_failed',
              })
            })
          }
          this.drainPendingSideEffects(ctx.container)
          throw err
        }
      }

      const runPostCommit = async () => {
        // Post-commit hooks and side effects run only after an atomic replay has
        // durably committed both the domain state and source/trace log state.
        if (allInterceptors.length) {
          const undoCtx = { input: log.commandPayload, logEntry: log, undoToken }
          const interceptorCtx: CommandInterceptorContext = {
            commandId: log.commandId,
            auth: ctx.auth ?? null,
            selectedOrganizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
            container: ctx.container,
            organizationScope: ctx.organizationScope ?? null,
            request: ctx.request ?? null,
          }
          await runCommandInterceptorsAfterUndo(
            allInterceptors, log.commandId, undoCtx, interceptorCtx,
            userFeatures, undoInterceptorMetadata,
          )
        }

        await this.invalidateCacheAfterUndo(log, ctx)
        await this.flushCrudSideEffects(ctx.container)
      }

      if (ambientReplay?.joinsAmbient) {
        if (!replayTransactionLifetime || !ownsTransactionLifetime(ambientReplay.em, replayTransactionLifetime)) {
          throw new Error('[internal] Ambient atomic replay lost its outer transaction lifetime owner')
        }
        onTransactionLifetimeComplete(ambientReplay.em, async (outcome) => {
          if (outcome === 'committed') await runPostCommit()
        })
        safeSetSpanAttributes(span, { 'command.post_commit': 'deferred' })
        return
      }

      await runPostCommit()
    })
    })
  }

  private buildUndoTraceLog(log: ActionLog, ctx: CommandRuntimeContext): ActionLogCreateInput | undefined {
    const snapshotBefore = log.snapshotAfter ?? null
    const snapshotAfter = log.snapshotBefore ?? null
    const changes =
      deriveChangesFromSnapshots(snapshotBefore, snapshotAfter)
      ?? invertRecordedChanges(log.changesJson)
      ?? undefined

    const baseContext = asRecord(log.contextJson) ?? {}
    const context = {
      ...baseContext,
      historyAction: 'undo',
      sourceLogId: log.id,
      sourceCommandId: log.commandId,
      ...(ctx.operationId ? {
        operationId: ctx.operationId,
        operationRecovery: { actor: resolveOperationActor(ctx), mode: 'undo' },
      } : {}),
    }

    const operationScope = resolveOperationLookupScope(ctx)
    return {
      tenantId: log.tenantId ?? operationScope.tenantId,
      organizationId: log.organizationId ?? operationScope.organizationId,
      actorUserId: ctx.auth?.sub ?? log.actorUserId ?? null,
      commandId: log.commandId,
      actionLabel: log.actionLabel ?? undefined,
      resourceKind: log.resourceKind ?? undefined,
      resourceId: log.resourceId ?? undefined,
      parentResourceKind: log.parentResourceKind ?? null,
      parentResourceId: log.parentResourceId ?? null,
      relatedResourceKind: log.relatedResourceKind ?? null,
      relatedResourceId: log.relatedResourceId ?? null,
      snapshotBefore,
      snapshotAfter,
      changes,
      context,
    }
  }

  private async resolveUserFeaturesForInterceptors(ctx: CommandRuntimeContext): Promise<string[]> {
    if (typeof ctx.auth?.sub !== 'string' || !ctx.auth.sub.trim()) return []
    type RbacLike = {
      getGrantedFeatures: (
        userId: string,
        opts: { tenantId: string | null; organizationId: string | null },
      ) => Promise<string[]>
      getGrantedFeaturesWithEntityManager?: (
        em: EntityManager,
        userId: string,
        opts: { tenantId: string | null; organizationId: string | null },
      ) => Promise<string[]>
    }
    let rbac: RbacLike | undefined
    try {
      rbac = ctx.container.resolve('rbacService') as RbacLike | undefined
    } catch {
      // Intentional: rbacService is not registered in all runtime contexts (CLI, tests, bootstrap).
      return []
    }
    const scope = {
      tenantId: ctx.auth.tenantId,
      organizationId: ctx.selectedOrganizationId ?? ctx.auth.orgId,
    }
    if (ctx.transactionalEm) {
      if (!rbac?.getGrantedFeaturesWithEntityManager) return []
      return await rbac.getGrantedFeaturesWithEntityManager(
        ctx.transactionalEm,
        ctx.auth.sub,
        scope,
      )
    }
    try {
      if (rbac?.getGrantedFeatures) {
        return await rbac.getGrantedFeatures(ctx.auth.sub, scope)
      }
    } catch {
      // Outside a transaction a failed lookup cannot poison anything; interceptors without
      // feature gating still run. Inside one the error is rethrown above, because the failed
      // query has already aborted the transaction.
    }
    return []
  }

  private async enforceReplayAuthorization<TInput, TResult>(
    handler: CommandHandler<TInput, TResult>,
    operation: 'undo' | 'redo',
    logEntry: CommandUndoLogEntry,
    ctx: CommandRuntimeContext,
    transactionalEm?: EntityManager,
    preResolvedScope?: ResolvedReplayScope,
  ): Promise<void> {
    let replayEm: EntityManager | undefined = transactionalEm ?? ctx.transactionalEm
    if (!replayEm && !(ctx.systemActor === true && !ctx.auth) && ctx.auth && handler.replayAuthorization) {
      const policy = handler.replayAuthorization
      const needsRbacOrScope = !('deny' in policy && policy.deny === true)
        && !('custom' in policy && policy.custom === true)
      if (needsRbacOrScope) {
        let rbac: ReplayRbacService | null = null
        try {
          const resolved = ctx.container?.resolve?.('rbacService') as ReplayRbacService | undefined
          if (resolved && typeof resolved === 'object') rbac = resolved
        } catch {
          rbac = null
        }
        const rbacRequiresEm = Boolean(
          rbac
          && (
            typeof rbac.loadAclWithEntityManager === 'function'
            || typeof rbac.userHasAllFeaturesWithEntityManager === 'function'
            || typeof rbac.resolveFeatureOrganizationAccessWithEntityManager === 'function'
          ),
        )
        const hasResolveScope = !preResolvedScope && 'resolveScope' in policy && typeof policy.resolveScope === 'function'
        if (rbacRequiresEm || hasResolveScope) {
          try {
            const rootEm = ctx.container.resolve('em') as EntityManager | undefined
            if (rootEm && typeof rootEm.fork === 'function') {
              // Isolated EM avoids stale identity-map reads during live replay authorization
              const forked = rootEm.fork()
              if (forked) {
                replayEm = forked
              } else if (rbacRequiresEm) {
                logger.warn('Command replay denied: forked EntityManager is unavailable for live RBAC check', {
                  commandId: handler.id,
                  operation,
                })
                throw forbidden('Forbidden')
              }
            } else if (rbacRequiresEm) {
              logger.warn('Command replay denied: EntityManager.fork unavailable for live RBAC check', {
                commandId: handler.id,
                operation,
              })
              throw forbidden('Forbidden')
            } else if (rootEm) {
              replayEm = rootEm
            }
          } catch (err) {
            if (isCrudHttpError(err) && err.status === 403) throw err
            logger.warn('Command replay failed to resolve or fork EntityManager for replay authorization', {
              err,
              commandId: handler.id,
              operation,
              rbacRequiresEm,
            })
            reportTelemetryError(err, {
              module: 'shared',
              code: 'shared.replay_em_fork_failed',
              attributes: { commandId: handler.id, operation },
            })
            if (rbacRequiresEm) {
              throw forbidden('Forbidden')
            }
          }
        }
      }
    }
    await enforceCommandReplayAuthorization({
      handler: handler as unknown as CommandHandler<unknown, unknown>,
      operation,
      logEntry,
      ctx,
      em: replayEm,
      preResolvedScope,
    })
  }

  private async runReplayTransactionGuard(
    ctx: CommandRuntimeContext,
    operation: 'undo' | 'redo',
    logEntry: CommandUndoLogEntry,
    transactionalEm?: EntityManager,
  ): Promise<ResolvedReplayScope | undefined> {
    if (!ctx.replayTransactionGuard) return undefined
    if (transactionalEm) {
      const result = await ctx.replayTransactionGuard({ operation, logEntry, transactionalEm })
      return result && typeof result === 'object' ? result.resolvedScope : undefined
    }
    const requestEm = ctx.container.resolve('em') as EntityManager
    const guardEm = typeof requestEm.fork === 'function' ? requestEm.fork() : requestEm
    await withAtomicFlush(guardEm, [async () => {
      await ctx.replayTransactionGuard!({ operation, logEntry, transactionalEm: guardEm })
    }], { transaction: true, label: `${logEntry.commandId}.${operation}.request-guard` })
    return undefined
  }

  private async claimRedoSource(
    ctx: CommandRuntimeContext,
    commandId: string,
    sourceLogId: string,
  ): Promise<RedoReplayClaim | null> {
    let service: CommandActionLogService | null = null
    try {
      service = ctx.container.resolve('actionLogService') as CommandActionLogService
    } catch {
      service = null
    }
    const transactionalEm = ctx.transactionalEm
    let claim: RedoReplayClaim | null
    if (service && typeof service.beginRedoReplay === 'function' && !hasOwnLegacyRedoOverride(service)) {
      claim = await service.beginRedoReplay(sourceLogId, transactionalEm)
    } else if (service && typeof service.claimForRedo === 'function' && typeof service.releaseRedoClaim === 'function') {
      const releaseClaim = service.releaseRedoClaim.bind(service)
      const claimed = transactionalEm
        ? await service.claimForRedo(sourceLogId, transactionalEm)
        : await service.claimForRedo(sourceLogId)
      claim = claimed
        ? {
            complete: async () => true,
            release: () => (transactionalEm ? releaseClaim(sourceLogId, transactionalEm) : releaseClaim(sourceLogId)),
          }
        : null
    } else {
      logger.warn('Redo source claim unavailable; replaying without an atomic claim', { commandId, sourceLogId })
      return null
    }
    if (!claim) throw new Error('[internal] Redo source already consumed')
    const activeClaim = claim
    return {
      complete: () => activeClaim.complete(),
      release: async () => {
        try {
          const released = await activeClaim.release()
          if (!released) logger.warn('Redo source claim was not held at release', { commandId, sourceLogId })
          return released
        } catch (releaseErr) {
          logger.error('Failed to release redo source claim', { commandId, sourceLogId, err: releaseErr })
          getTelemetryRuntime()?.reportError(releaseErr, {
            module: 'shared',
            code: 'shared.redo_claim_release_failed',
          })
          return false
        }
      },
    }
  }

  private runWithCommandWritePin<TInput, T>(
    commandId: string,
    options: CommandExecutionOptions<TInput>,
    fn: () => Promise<T>,
  ): Promise<T> {
    return runWithContainerWritePin(options.ctx.container, resolveCommandPinTenant(commandId, options), fn)
  }

  private resolveUndoPinTenant(logTenantId: string | null | undefined, ctx: CommandRuntimeContext): string | null {
    return logTenantId ?? ctx.tenantId ?? ctx.organizationScope?.tenantId ?? ctx.auth?.tenantId ?? null
  }

  private async resolveHandler<TInput, TResult>(commandId: string): Promise<CommandHandler<TInput, TResult>> {
    const handler = (await commandRegistry.load(commandId)) as CommandHandler<TInput, TResult> | null
    if (!handler) {
      const moduleName = commandId.split('.')[0]
      const registered = commandRegistry.list()
      const sameModule = registered.filter((id) => id.split('.')[0] === moduleName)
      const registeredLoaders = commandRegistry.listLoaders()
      const sameModuleLoaders = registeredLoaders.filter((id) => id === commandId || id.startsWith(`${moduleName}:`))
      const hint = sameModule.length > 0
        ? ` Registered commands for module "${moduleName}": [${sameModule.join(', ')}].`
        : sameModuleLoaders.length > 0
          ? ` Command loaders for module "${moduleName}" were registered but none loaded "${commandId}".`
          : ` No commands or command loaders registered for module "${moduleName}". Ensure the command file is imported or generated lazy command loaders are registered.`
      throw new Error(`Command handler not registered for id ${commandId}.${hint}`)
    }
    return handler
  }

  private async prepareSnapshots<TInput, TResult>(
    handler: CommandHandler<TInput, TResult>,
    options: CommandExecutionOptions<TInput>
  ): Promise<{ before?: unknown }> {
    if (!handler.prepare) return {}
    try {
      return (await handler.prepare(options.input, options.ctx)) || {}
    } catch (err) {
      throw err
    }
  }

  private async captureAfter<TInput, TResult>(
    handler: CommandHandler<TInput, TResult>,
    options: CommandExecutionOptions<TInput>,
    result: TResult
  ): Promise<unknown> {
    if (!handler.captureAfter) return undefined
    return handler.captureAfter(options.input, result, options.ctx)
  }

  private async buildLog<TInput, TResult>(
    handler: CommandHandler<TInput, TResult>,
    options: CommandExecutionOptions<TInput>,
    result: TResult,
    snapshots: { before?: unknown; after?: unknown }
  ): Promise<CommandLogMetadata | null> {
    if (!handler.buildLog) return null
    const args: CommandLogBuilderArgs<TInput, TResult> = {
      input: options.input,
      result,
      ctx: options.ctx,
      snapshots,
    }
    return (await handler.buildLog(args)) || null
  }

  private mergeMetadata(primary?: CommandLogMetadata | null, secondary?: CommandLogMetadata | null): CommandLogMetadata | null {
    if (!primary && !secondary) return null
    return {
      skipLog: secondary?.skipLog ?? primary?.skipLog ?? false,
      replayable:
        secondary?.replayable === false || primary?.replayable === false
          ? false
          : secondary?.replayable ?? primary?.replayable,
      tenantId: secondary?.tenantId ?? primary?.tenantId ?? null,
      organizationId: secondary?.organizationId ?? primary?.organizationId ?? null,
      actorUserId: secondary?.actorUserId ?? primary?.actorUserId ?? null,
      onBehalfOfUserId: secondary?.onBehalfOfUserId ?? primary?.onBehalfOfUserId ?? null,
      actionLabel: secondary?.actionLabel ?? primary?.actionLabel ?? null,
      resourceKind: secondary?.resourceKind ?? primary?.resourceKind ?? null,
      resourceId: secondary?.resourceId ?? primary?.resourceId ?? null,
      parentResourceKind: secondary?.parentResourceKind ?? primary?.parentResourceKind ?? null,
      parentResourceId: secondary?.parentResourceId ?? primary?.parentResourceId ?? null,
      relatedResourceKind: secondary?.relatedResourceKind ?? primary?.relatedResourceKind ?? null,
      relatedResourceId: secondary?.relatedResourceId ?? primary?.relatedResourceId ?? null,
      undoToken: secondary?.undoToken ?? primary?.undoToken ?? null,
      // A redacted redo input always wins: it exists precisely because the raw
      // input carries a secret that must not reach `action_logs`.
      redoInput: secondary?.redoInput !== undefined ? secondary.redoInput : primary?.redoInput,
      payload: secondary?.payload ?? primary?.payload ?? null,
      snapshotBefore: secondary?.snapshotBefore ?? primary?.snapshotBefore ?? null,
      snapshotAfter: secondary?.snapshotAfter ?? primary?.snapshotAfter ?? null,
      changes: secondary?.changes ?? primary?.changes ?? null,
      context: secondary?.context ?? primary?.context ?? null,
    }
  }

  private async persistLog<TInput>(
    commandId: string,
    options: CommandExecutionOptions<TInput>,
    metadata: CommandLogMetadata | null,
    undoable: boolean,
    recovery?: Pick<CommandOperationRecord, 'mode' | 'sourceLogId'>,
  ): Promise<ActionLog | null> {
    if (!metadata) return null
    if (metadata.skipLog) return null
    const resourceKind =
      typeof metadata.resourceKind === 'string' ? metadata.resourceKind : null
    if (resourceKind && SKIPPED_ACTION_LOG_RESOURCE_KINDS.has(resourceKind)) {
      return null
    }
    let service: CommandActionLogService | null = null
    try {
      service = (options.ctx.container.resolve('actionLogService') as CommandActionLogService)
    } catch {
      service = null
    }
    if (!service) return null

    const operationScope = resolveOperationLookupScope(options.ctx)
    const tenantId = metadata.tenantId ?? operationScope.tenantId
    const organizationId = metadata.organizationId ?? operationScope.organizationId
    // On-behalf-of attribution (Wave 4 P2): when `ctx.runAs` is set the actor is
    // the agent principal and the human it acts for is recorded separately. This
    // funnels agent writes through the SAME ActionLog path as a human's — only the
    // attribution differs (actorUserId=agent, onBehalfOfUserId=human, source='agent').
    const runAs = options.ctx.runAs ?? null
    const actorUserId = runAs?.actorUserId ?? metadata.actorUserId ?? options.ctx.auth?.sub ?? null
    const onBehalfOfUserId = runAs ? (runAs.onBehalfOfUserId ?? null) : (metadata.onBehalfOfUserId ?? null)
    const systemActorContext = !actorUserId && options.ctx.systemActor === true
      ? { systemActor: 'system:command' }
      : null
    const payload: Record<string, unknown> = {
      tenantId: tenantId ?? undefined,
      organizationId: organizationId ?? undefined,
      actorUserId: actorUserId ?? undefined,
      onBehalfOfUserId: onBehalfOfUserId ?? undefined,
      commandId,
    }

    if (metadata) {
      if ('actionLabel' in metadata && metadata.actionLabel != null) payload.actionLabel = metadata.actionLabel
      if ('resourceKind' in metadata && metadata.resourceKind != null) payload.resourceKind = metadata.resourceKind
      if ('resourceId' in metadata && metadata.resourceId != null) payload.resourceId = metadata.resourceId
      if ('parentResourceKind' in metadata && metadata.parentResourceKind != null) payload.parentResourceKind = metadata.parentResourceKind
      if ('parentResourceId' in metadata && metadata.parentResourceId != null) payload.parentResourceId = metadata.parentResourceId
      if ('relatedResourceKind' in metadata && metadata.relatedResourceKind != null) payload.relatedResourceKind = metadata.relatedResourceKind
      if ('relatedResourceId' in metadata && metadata.relatedResourceId != null) payload.relatedResourceId = metadata.relatedResourceId
      if ('undoToken' in metadata && metadata.undoToken != null) payload.undoToken = metadata.undoToken
      if ('payload' in metadata && metadata.payload !== undefined) payload.commandPayload = metadata.payload
      if ('snapshotBefore' in metadata && metadata.snapshotBefore !== undefined) payload.snapshotBefore = metadata.snapshotBefore
      if ('snapshotAfter' in metadata && metadata.snapshotAfter !== undefined) payload.snapshotAfter = metadata.snapshotAfter
      if ('changes' in metadata && metadata.changes !== undefined && metadata.changes !== null) payload.changes = metadata.changes
      if ('context' in metadata && metadata.context !== undefined && metadata.context !== null) {
        payload.context = { ...(systemActorContext ?? {}), ...metadata.context }
      } else if (systemActorContext) {
        payload.context = systemActorContext
      }
    }

    if (runAs) {
      // Stamp the audit source so `deriveActionLogSource` projects `sourceKey='agent'`.
      // Merge into any caller-provided context rather than replacing it.
      const baseContext = asRecord(payload.context) ?? {}
      payload.context = { ...baseContext, source: runAs.source }
    }

    const correlationContext = mergeAuditCorrelation(asRecord(payload.context), options.ctx.auditCorrelation)
    if (correlationContext) payload.context = correlationContext
    const ambientCorrelationContext = mergeAuditCorrelation(asRecord(payload.context), getAmbientAuditCorrelation())
    if (ambientCorrelationContext) payload.context = ambientCorrelationContext

    const operationId = options.operationId ?? options.ctx.operationId
    if (operationId) {
      const baseContext = asRecord(payload.context) ?? {}
      const context: Record<string, unknown> = { ...baseContext, operationId }
      delete context.operationRecovery
      const mode = recovery?.mode ?? (options.redoLogEntry ? 'redo' : 'execute')
      if (
        mode !== 'execute' || runAs || onBehalfOfUserId || actorUserId !== (options.ctx.auth?.sub ?? null)
        || baseContext.historyAction === 'undo' || baseContext.source === 'agent'
      ) {
        context.operationRecovery = {
          actor: resolveOperationActor(options.ctx),
          mode,
          sourceLogId: recovery?.sourceLogId ?? options.redoLogEntry?.id ?? null,
        }
      }
      payload.context = context
    }

    if (metadata.replayable === false) {
      delete payload.commandPayload
    } else if (undoable) {
      const redoInput = metadata.redoInput !== undefined ? metadata.redoInput : options.input
      const redoEnvelope = wrapRedoPayload('commandPayload' in payload ? (payload.commandPayload as unknown) : undefined, redoInput)
      payload.commandPayload = redoEnvelope
    }

    return options.ctx.transactionalEm
      ? await service.log(payload as ActionLogCreateInput, options.ctx.transactionalEm)
      : await service.log(payload as ActionLogCreateInput)
  }

  private isUndoable(handler: CommandHandler<unknown, unknown>): boolean {
    return handler.isUndoable !== false && typeof handler.undo === 'function'
  }

  private async invalidateCacheAfterExecute<TResult>(
    commandId: string,
    options: CommandExecutionOptions<unknown>,
    result: TResult,
    metadata: CommandLogMetadata | null
  ): Promise<void> {
    const resource = typeof metadata?.resourceKind === 'string' ? metadata.resourceKind : null
    if (!resource) return
    try {
      const ctx = options.ctx
      const resultRecord = asRecord(result)
      const resultEntity = asRecord(resultRecord?.entity)
      const inputRecord = asRecord(options.input)
      const inputEntity = asRecord(inputRecord?.entity)

      const recordId = pickFirstIdentifier(
        metadata?.resourceId,
        extractPrimaryIdFromCommandResult(result),
        resultRecord?.entityId,
        resultRecord?.id,
        resultRecord?.recordId,
        resultEntity?.id,
        inputRecord?.id,
        inputRecord?.entityId,
        inputRecord?.recordId,
        inputEntity?.id
      )

      const organizationId = pickFirstIdentifier(
        metadata?.organizationId,
        resultRecord?.organizationId,
        resultEntity?.organizationId,
        inputRecord?.organizationId,
        inputEntity?.organizationId,
        ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null
      )

      const tenantId = pickFirstIdentifier(
        metadata?.tenantId,
        resultRecord?.tenantId,
        resultEntity?.tenantId,
        inputRecord?.tenantId,
        inputEntity?.tenantId,
        ctx.auth?.tenantId ?? null
      )

      const fallbackTenant = pickFirstIdentifier(metadata?.tenantId, ctx.auth?.tenantId ?? null)

      const aliasSet = new Set<string>()
      for (const alias of extractAliasList(metadata?.context ?? null)) {
        aliasSet.add(alias)
      }
      const derived = deriveResourceFromCommandId(commandId)
      if (derived) aliasSet.add(derived)
      const aliasExtras = Array.from(aliasSet)
      await invalidateCrudCache(
        ctx.container,
        resource,
        { id: recordId, organizationId, tenantId },
        fallbackTenant,
        `command:${commandId}:execute`,
        aliasExtras
      )
    } catch (err) {
      if (isCrudCacheDebugEnabled()) {
        try {
          logger.debug('Cache execute-invalidation failed', { commandId, err })
        } catch {}
      }
    }
  }

  private async invalidateCacheAfterUndo(log: ActionLog, ctx: CommandRuntimeContext): Promise<void> {
    const resource = typeof log.resourceKind === 'string' ? log.resourceKind : null
    if (!resource) return
    try {
      const recordId = pickFirstIdentifier(log.resourceId)
      const organizationId = pickFirstIdentifier(log.organizationId, ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null)
      const tenantId = pickFirstIdentifier(log.tenantId, ctx.auth?.tenantId ?? null)
      const fallbackTenant = pickFirstIdentifier(log.tenantId, ctx.auth?.tenantId ?? null)
      const aliasSet = new Set<string>()
      for (const alias of extractAliasList(log.contextJson ?? null)) {
        aliasSet.add(alias)
      }
      const derived = deriveResourceFromCommandId(log.commandId)
      if (derived) aliasSet.add(derived)
      const aliasExtras = Array.from(aliasSet)
      await invalidateCrudCache(
        ctx.container,
        resource,
        { id: recordId, organizationId, tenantId },
        fallbackTenant,
        `command:${log.commandId}:undo`,
        aliasExtras
      )
    } catch (err) {
      if (isCrudCacheDebugEnabled()) {
        try {
          logger.debug('Cache undo-invalidation failed', { commandId: log.commandId, err })
        } catch {}
      }
    }
  }

  private drainPendingSideEffects(container: AwilixContainer): QueuedCrudSideEffect[] {
    try {
      const dataEngine = container.resolve('dataEngine') as DataEngine | undefined
      if (dataEngine && typeof dataEngine.drainPendingOrmEntityChanges === 'function') {
        return dataEngine.drainPendingOrmEntityChanges()
      }
    } catch {
      // optional DI registration
    }
    return []
  }

  private async replayPendingSideEffects(
    container: AwilixContainer,
    entries: readonly QueuedCrudSideEffect[],
    suppress?: BulkImportSuppression,
  ): Promise<void> {
    if (!entries.length) return
    try {
      const dataEngine = container.resolve('dataEngine') as DataEngine | undefined
      if (!dataEngine) return
      if (typeof dataEngine.replayOrmEntityChanges === 'function') {
        await dataEngine.replayOrmEntityChanges(entries, suppress)
        return
      }
      for (const entry of entries) {
        dataEngine.markOrmEntityChange({
          action: entry.action,
          entity: entry.entity,
          identifiers: entry.identifiers,
          syncOrigin: entry.syncOrigin ?? null,
          actorUserId: entry.actorUserId ?? null,
          events: entry.events,
          indexer: entry.indexer,
        })
      }
      await dataEngine.flushOrmEntityChanges(suppress)
    } catch (error) {
      if (isReadProjectionAlwaysConsistent()) {
        throw error
      }
    }
  }

  private buildRecoveryLogMetadata<TInput, TResult>(
    options: CommandExecutionOptions<TInput>,
    partialMeta: CommandLogMetadata | null,
    result: TResult,
    pendingEffects: readonly QueuedCrudSideEffect[],
  ): CommandLogMetadata {
    const scope = resolveOperationLookupScope(options.ctx)
    const firstEffect = pendingEffects[0]
    const inferredResourceId = pickFirstIdentifier(
      partialMeta?.resourceId,
      options.metadata?.resourceId,
      firstEffect?.identifiers?.id,
      extractPrimaryIdFromCommandResult(result),
    )
    const inferredResourceKind =
      partialMeta?.resourceKind
      ?? options.metadata?.resourceKind
      ?? (firstEffect?.events ? `${firstEffect.events.module}.${firstEffect.events.entity}` : null)
    const tenantId =
      partialMeta?.tenantId
      ?? options.metadata?.tenantId
      ?? firstEffect?.identifiers?.tenantId
      ?? scope.tenantId
    const organizationId =
      partialMeta?.organizationId
      ?? options.metadata?.organizationId
      ?? firstEffect?.identifiers?.organizationId
      ?? scope.organizationId
    return {
      ...(options.metadata ?? {}),
      ...(partialMeta ?? {}),
      ...(inferredResourceKind ? { resourceKind: inferredResourceKind } : {}),
      ...(inferredResourceId ? { resourceId: inferredResourceId } : {}),
      tenantId,
      organizationId,
    }
  }

  private async flushCrudSideEffects(container: AwilixContainer, suppress?: BulkImportSuppression): Promise<void> {
    try {
      const dataEngine = (container.resolve('dataEngine') as DataEngine)
      await dataEngine.flushOrmEntityChanges(suppress)
    } catch (error) {
      if (isReadProjectionAlwaysConsistent()) {
        throw error
      }
      // best-effort: failures should not block command execution
    }
  }
}

type RedoEnvelope = {
  __redoInput: unknown
  [key: string]: unknown
}

function wrapRedoPayload(existing: unknown, input: unknown): RedoEnvelope {
  if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
    const envelope: RedoEnvelope = { __redoInput: input }
    if (existing !== undefined) envelope.value = existing
    return envelope
  }
  const current = existing as Record<string, unknown>
  if ('__redoInput' in current && current.__redoInput !== undefined) {
    return current as RedoEnvelope
  }
  return { __redoInput: input, ...current }
}
