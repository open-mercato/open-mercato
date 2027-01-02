import type { AwilixContainer } from 'awilix'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  normalizePrivacyIdentifier,
  type PrivacyEraseMode,
  type PrivacyErasePhase,
  type PrivacyEraseExecutionContext,
  type PrivacyEraseReceiptTransaction,
  type PrivacyEraseTableBreakdown,
  type PrivacyErasureRecordRef,
  type PrivacyHardDeletePolicy,
  type PrivacyIdentifier,
  type PrivacyLookup,
  type PrivacyPostEraseContext,
  type PrivacyRetainedEntry,
  type PrivacyScope,
  type PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import type {
  DataExitErasureCheckpoint,
  DataExitErasureReport,
  DataExitErasureReportClassEntry,
  DataExitRun,
  DataExitRunItem,
  DataExitRunItemErasureCheckpoint,
  DataExitSubjectRequest,
} from '../data/entities'
import { erasureReportExpiry, resolveDataExitConfig, type DataExitRuntimeConfig } from './config'
import type { DataExitItemStatus } from './constants'
import {
  buildCoverageUnknownBlockers,
  canonicalJson,
  normalizeErasureRefs,
  previewSubjectErasure,
  sha256Hex,
  type SubjectErasurePreviewBlocker,
} from './subjectErasurePlanner'
import {
  assertKnownSubjectKinds,
  getCanonicalSubjectKinds,
  getEffectiveErasePhase,
  getOrderedErasureClasses,
  getSupportedEraseModes,
  resolveAnyPrivacyHandler,
  type PrivacyOperationHandler,
  resolveErasureHandler,
  resolvePostEraseHandler,
  type NotCoveredModuleEntry,
  type RegisteredPrivacyClass,
  type SubjectPrivacyRegistry,
} from './subjectRegistry'

const logger = createLogger('data_exit').child({ component: 'subject-erasure-executor' })

export const ERASURE_KNOWN_LIMITS: readonly string[] = [
  'Prior whole-scope (tenant or organization) export archives remain immutable until their scheduled expiry.',
  'Database backups captured prior to this erasure are immutable; replay this minimized erasure register before reopening restored backups.',
]

export const ERASURE_BACKUP_RESTORE_NOTICE =
  'Store this minimized erasure certificate outside the primary database backup and replay it before reopening any backup captured before finishedAt.'

export type ErasureItemExecutionState = {
  moduleId: string
  strategyId: string
  classId: string
  erasePhase: PrivacyErasePhase
  format: string
  status: DataExitItemStatus
  recordsDone: number
  filesDone: number
  bytesDone: number
  errorCode: string | null
  erasureCheckpoint: DataExitRunItemErasureCheckpoint
}

export type ErasureExecutionResult = {
  status: 'completed' | 'incomplete' | 'refused' | 'cancelled'
  items: ErasureItemExecutionState[]
  checkpoint: DataExitErasureCheckpoint
  scrubbedSubjectRequest: DataExitSubjectRequest | null
  report: DataExitErasureReport | null
  reportExpiresAt: Date | null
  blockers: SubjectErasurePreviewBlocker[]
  errorCode: string | null
  totals: {
    deleted: number
    anonymized: number
    retained: number
    files: number
    records: number
  }
}

export type ErasureExecutorDeps = {
  container: AwilixContainer
  resolveHandler?: (dataClass: RegisteredPrivacyClass) => PrivacyOperationHandler | null
  now?: () => Date
  config?: DataExitRuntimeConfig
  verifyPreflightTargets?: () => Promise<SubjectErasurePreviewBlocker[]>
  beginEffects?: (checkpoint: DataExitErasureCheckpoint) => Promise<boolean>
  ownerReceiptTransaction?: (receiptId: string) => PrivacyEraseReceiptTransaction
  onCheckpoint?: (state: {
    checkpoint: DataExitErasureCheckpoint
    items: readonly ErasureItemExecutionState[]
    progress: { done: number; total: number; currentClass: string }
  }) => Promise<void>
}

export function strategyIdForClass(classId: string): string {
  return `privacy:${classId}`
}

export function buildErasurePlanItems(registry: SubjectPrivacyRegistry): Array<{
  moduleId: string
  strategyId: string
  format: string
}> {
  const ordered = getOrderedErasureClasses(registry)
  const all = [...ordered.dependants, ...ordered.roots, ...ordered.postErase]
  return all.map((dataClass) => ({
    moduleId: dataClass.moduleId,
    strategyId: strategyIdForClass(dataClass.id),
    format: 'erasure',
  }))
}

export function scrubSubjectRequestPii(
  subjectRequest: DataExitSubjectRequest | null | undefined,
): DataExitSubjectRequest | null {
  if (!subjectRequest) return null
  return {
    ...subjectRequest,
    identifiers: [],
    subjects: (subjectRequest.subjects ?? []).map((entry) => ({
      kind: entry.kind,
      id: entry.id,
      maskedLabel: '',
    })),
  }
}

export function computeCertificateSha256(
  reportWithoutHash: Omit<DataExitErasureReport, 'certificateSha256'>,
): string {
  return sha256Hex(canonicalJson(reportWithoutHash))
}

function sanitizeRetainedEntries(entries: readonly PrivacyRetainedEntry[]): PrivacyRetainedEntry[] {
  return entries.map((entry) => ({
    table: entry.table,
    reason: entry.reason,
    count: entry.count,
    retainedUntil: entry.retainedUntil ?? null,
    ...(entry.disposition ? { disposition: entry.disposition } : {}),
    ...(entry.subject ? { subject: { kind: entry.subject.kind, id: entry.subject.id } } : {}),
    ...(entry.requiresRootRef
      ? { requiresRootRef: { kind: entry.requiresRootRef.kind, id: entry.requiresRootRef.id } }
      : {}),
  }))
}

export function buildMinimizedErasureReport(input: {
  run: Pick<
    DataExitRun,
    | 'id'
    | 'kind'
    | 'erasurePolicy'
    | 'reasonCode'
    | 'ticketRef'
    | 'tenantId'
    | 'organizationId'
    | 'requestedByUserId'
    | 'approvedByUserId'
    | 'startedAt'
    | 'createdAt'
  >
  via: 'ui' | 'api' | 'cli'
  finishedAt: Date
  subjects: PrivacySubject[]
  escalatedSubjects: PrivacySubject[]
  identifierKinds: string[]
  items: readonly ErasureItemExecutionState[]
  filesDeleted: number
  notCovered: NotCoveredModuleEntry[]
}): DataExitErasureReport {
  const mode: PrivacyEraseMode = input.run.kind === 'subject_delete' ? 'hard_delete' : 'anonymize'
  const policy: PrivacyHardDeletePolicy = input.run.erasurePolicy ?? 'strict'
  const classes: DataExitErasureReportClassEntry[] = input.items.map((item) => ({
    classId: item.classId,
    moduleId: item.moduleId,
    erasePhase: item.erasePhase,
    status: item.status,
    deleted: item.erasureCheckpoint.deleted,
    anonymized: item.erasureCheckpoint.anonymized,
    retained: sanitizeRetainedEntries(item.erasureCheckpoint.retained),
    tableBreakdown: item.erasureCheckpoint.tableBreakdown,
    errorCode: item.errorCode,
  }))

  const deleted = classes.reduce((acc, c) => acc + c.deleted, 0)
  const anonymized = classes.reduce((acc, c) => acc + c.anonymized, 0)
  const retained = classes.reduce(
    (acc, c) => acc + c.retained.reduce((rAcc, r) => rAcc + r.count, 0),
    0,
  )

  const base: Omit<DataExitErasureReport, 'certificateSha256'> = {
    schemaVersion: 1,
    runId: input.run.id,
    mode,
    policy,
    via: input.via,
    reasonCode: input.run.reasonCode ?? null,
    ticketRef: input.run.ticketRef ?? null,
    tenantId: input.run.tenantId,
    organizationId: input.run.organizationId ?? null,
    requestedByUserId: input.run.requestedByUserId ?? null,
    approvedByUserId: input.run.approvedByUserId ?? null,
    startedAt: (input.run.startedAt ?? input.run.createdAt).toISOString(),
    finishedAt: input.finishedAt.toISOString(),
    subjects: input.subjects.map((s) => ({ kind: s.kind, id: s.id })),
    escalatedSubjects: input.escalatedSubjects.map((s) => ({ kind: s.kind, id: s.id })),
    identifierKinds: [...input.identifierKinds].sort((a, b) => a.localeCompare(b)),
    classes,
    notCovered: input.notCovered,
    knownLimits: [...ERASURE_KNOWN_LIMITS],
    backupRestoreNotice: ERASURE_BACKUP_RESTORE_NOTICE,
    totals: {
      deleted,
      anonymized,
      retained,
      filesDeleted: input.filesDeleted,
    },
  }

  return {
    ...base,
    certificateSha256: computeCertificateSha256(base),
  }
}

function defaultCheckpoint(via: 'ui' | 'api' | 'cli'): DataExitErasureCheckpoint {
  return {
    version: 1,
    via,
    domainEffectsCommitted: false,
    lockedSubjects: [],
    escalatedSubjects: [],
    touchedRefs: [],
    deletedRefs: [],
    anonymizedRefs: [],
    attachmentOwnerRefs: [],
    filesToDelete: [],
    receiptWatermark: 0,
    cleanupWatermark: 0,
  }
}

function defaultItemCheckpoint(dataClass: RegisteredPrivacyClass): DataExitRunItemErasureCheckpoint {
  return {
    version: 1,
    erasePhase: getEffectiveErasePhase(dataClass),
    deleted: 0,
    anonymized: 0,
    retained: [],
    tableBreakdown: [],
    pending: null,
    completedSubjects: [],
  }
}

function dedupeRefs(refs: PrivacyErasureRecordRef[]): PrivacyErasureRecordRef[] {
  const seen = new Map<string, PrivacyErasureRecordRef>()
  for (const ref of refs) {
    const key = `${ref.entityType}\0${ref.recordId}\0${ref.organizationId ?? ''}`
    if (!seen.has(key)) seen.set(key, ref)
  }
  return Array.from(seen.values())
}

function mergeBreakdown(
  existing: PrivacyEraseTableBreakdown[],
  incoming: PrivacyEraseTableBreakdown[] | undefined,
): PrivacyEraseTableBreakdown[] {
  if (!incoming || incoming.length === 0) return existing
  const map = new Map<string, PrivacyEraseTableBreakdown>(
    existing.map((e) => [`${e.table}\0${e.action}\0${e.reason ?? ''}`, { ...e }]),
  )
  for (const entry of incoming) {
    const key = `${entry.table}\0${entry.action}\0${entry.reason ?? ''}`
    const prev = map.get(key)
    if (!prev) {
      map.set(key, { ...entry })
    } else {
      prev.count += entry.count
    }
  }
  return Array.from(map.values())
}

function buildLookup(identifiers: PrivacyIdentifier[]): PrivacyLookup {
  const emails = identifiers.filter((e) => e.kind === 'email').map((e) => e.value)
  const phones = identifiers.filter((e) => e.kind === 'phone').map((e) => e.value)
  return {
    ...(emails.length > 0 ? { emails } : {}),
    ...(phones.length > 0 ? { phones } : {}),
    ...(identifiers.length > 0 ? { identifiers } : {}),
  }
}

function hasSubject(list: readonly PrivacySubject[], target: PrivacySubject): boolean {
  return list.some((s) => s.kind === target.kind && s.id === target.id)
}

export async function executeSubjectErasure(
  input: {
    run: DataExitRun
    subjectRequest: DataExitSubjectRequest | null
    registry: SubjectPrivacyRegistry
    existingItems?: readonly DataExitRunItem[]
    existingCheckpoint?: DataExitErasureCheckpoint | null
    via?: 'ui' | 'api' | 'cli'
  },
  deps: ErasureExecutorDeps,
): Promise<ErasureExecutionResult> {
  const nowFn = deps.now ?? (() => new Date())
  const config = deps.config ?? resolveDataExitConfig()
  const via = input.via ?? input.existingCheckpoint?.via ?? 'api'
  const mode: PrivacyEraseMode = input.run.kind === 'subject_delete' ? 'hard_delete' : 'anonymize'
  const policy: PrivacyHardDeletePolicy = input.run.erasurePolicy ?? 'strict'
  const fallbackOrgId = input.run.organizationId ?? null
  const scope: PrivacyScope = {
    tenantId: input.run.tenantId,
    ...(input.run.organizationId ? { organizationId: input.run.organizationId } : {}),
  }

  const subjects: PrivacySubject[] = (input.subjectRequest?.subjects ?? []).map((s) => ({
    kind: s.kind,
    id: s.id,
  }))
  assertKnownSubjectKinds(input.registry, subjects)
  const normalizedIdentifiers: PrivacyIdentifier[] = (input.subjectRequest?.identifiers ?? [])
    .map((entry) => normalizePrivacyIdentifier(entry, input.registry.normalizeModes))
    .filter((entry) => entry.value.length > 0)
  const identifierKinds = Array.from(
    new Set((input.subjectRequest?.identifiers ?? []).map((entry) => entry.kind)),
  ).sort((a, b) => a.localeCompare(b))
  const lookup = buildLookup(normalizedIdentifiers)
  const requestedIdKinds = new Set(normalizedIdentifiers.map((e) => e.kind))

  const ordered = getOrderedErasureClasses(input.registry)
  const allOrdered = [...ordered.dependants, ...ordered.roots, ...ordered.postErase]

  const checkpoint: DataExitErasureCheckpoint = input.existingCheckpoint
    ? {
        ...defaultCheckpoint(via),
        ...input.existingCheckpoint,
        lockedSubjects: [...(input.existingCheckpoint.lockedSubjects ?? [])],
        escalatedSubjects: [...(input.existingCheckpoint.escalatedSubjects ?? [])],
        touchedRefs: [...(input.existingCheckpoint.touchedRefs ?? [])],
        deletedRefs: [...(input.existingCheckpoint.deletedRefs ?? [])],
        anonymizedRefs: [...(input.existingCheckpoint.anonymizedRefs ?? [])],
        attachmentOwnerRefs: [...(input.existingCheckpoint.attachmentOwnerRefs ?? [])],
        filesToDelete: [...(input.existingCheckpoint.filesToDelete ?? [])],
      }
    : defaultCheckpoint(via)

  const existingByStrategy = new Map((input.existingItems ?? []).map((item) => [item.strategyId, item]))
  const itemStates = new Map<string, ErasureItemExecutionState>()
  for (const dataClass of allOrdered) {
    const strategyId = strategyIdForClass(dataClass.id)
    const stored = existingByStrategy.get(strategyId)
    const storedCp = stored?.erasureCheckpoint
    const itemCp: DataExitRunItemErasureCheckpoint = storedCp
      ? {
          ...defaultItemCheckpoint(dataClass),
          ...storedCp,
          retained: [...(storedCp.retained ?? [])],
          tableBreakdown: [...(storedCp.tableBreakdown ?? [])],
          completedSubjects: [...(storedCp.completedSubjects ?? [])],
        }
      : defaultItemCheckpoint(dataClass)
    itemStates.set(strategyId, {
      moduleId: dataClass.moduleId,
      strategyId,
      classId: dataClass.id,
      erasePhase: getEffectiveErasePhase(dataClass),
      format: 'erasure',
      status: stored?.status ?? 'queued',
      recordsDone: stored ? Number(stored.recordsDone) : itemCp.deleted + itemCp.anonymized,
      filesDone: stored?.filesDone ?? 0,
      bytesDone: 0,
      errorCode: stored?.errorCode ?? null,
      erasureCheckpoint: itemCp,
    })
  }

  const orderedItemArray = () => allOrdered.map((dc) => itemStates.get(strategyIdForClass(dc.id))!)

  const getAnyHandler = (dc: RegisteredPrivacyClass): PrivacyOperationHandler | null =>
    deps.resolveHandler ? deps.resolveHandler(dc) : resolveAnyPrivacyHandler(deps.container, dc)
  const getEraseHandler = (dc: RegisteredPrivacyClass) => {
    if (deps.resolveHandler) {
      const handler = deps.resolveHandler(dc)
      if (!handler || typeof handler.eraseSubject !== 'function') return null
      if (dc.capabilities && !dc.capabilities.includes('erase')) return null
      return handler as PrivacyOperationHandler & { eraseSubject: NonNullable<PrivacyOperationHandler['eraseSubject']> }
    }
    return resolveErasureHandler(deps.container, dc)
  }
  const getPostHandler = (dc: RegisteredPrivacyClass) => {
    if (deps.resolveHandler) {
      const handler = deps.resolveHandler(dc)
      if (!handler || typeof handler.postErase !== 'function') return null
      if (dc.capabilities && !dc.capabilities.includes('post_erase')) return null
      return handler as PrivacyOperationHandler & { postErase: NonNullable<PrivacyOperationHandler['postErase']> }
    }
    return resolvePostEraseHandler(deps.container, dc)
  }

  // Step 1: Pre-flight dry-run recheck (TOCTOU protection) before ANY lock or write
  const coverageBlockers = buildCoverageUnknownBlockers(input.registry)
  const hasCoverageGap = coverageBlockers.length > 0
  const hasOwnerReceipts = Boolean(
    Object.keys(checkpoint.ownerReceipts?.erase ?? {}).length ||
    Object.keys(checkpoint.ownerReceipts?.lock ?? {}).length,
  )
  const isFreshRun =
    !hasOwnerReceipts && !checkpoint.domainEffectsCommitted && checkpoint.lockedSubjects.length === 0
  const authUserRoots = ordered.roots.filter((dc) => dc.subjectKinds.includes('auth:user'))
  const authUserTargetsPending =
    authUserRoots.length > 0
      ? authUserRoots.some((dc) => itemStates.get(strategyIdForClass(dc.id))?.status !== 'done')
      : ordered.dependants.some(
          (dc) =>
            (dc.subjectKinds.includes('auth:user') || (dc.identifierKinds ?? []).includes('user_id')) &&
            itemStates.get(strategyIdForClass(dc.id))?.status !== 'done',
        )

  if (!hasCoverageGap && deps.verifyPreflightTargets && (isFreshRun || authUserTargetsPending)) {
    const targetAuthBlockers = await deps.verifyPreflightTargets()
    if (targetAuthBlockers.length > 0) {
      const effectsStarted = !isFreshRun || checkpoint.effectsStarted === true
      const items = orderedItemArray()
      return {
        status: effectsStarted ? 'incomplete' : 'refused',
        items,
        checkpoint,
        scrubbedSubjectRequest: effectsStarted ? null : scrubSubjectRequestPii(input.subjectRequest),
        report: null,
        reportExpiresAt: effectsStarted ? erasureReportExpiry(config, nowFn()) : null,
        blockers: targetAuthBlockers,
        errorCode: 'erasure_refused_preflight',
        totals: effectsStarted
          ? summarizeTotals(items, checkpoint)
          : { deleted: 0, anonymized: 0, retained: 0, files: 0, records: 0 },
      }
    }
  }

  if (isFreshRun) {
    const preflight = await previewSubjectErasure(
      {
        container: deps.container,
        registry: input.registry,
        resolveHandler: deps.resolveHandler,
        now: nowFn,
      },
      {
        scope,
        actorUserId: input.run.requestedByUserId ?? 'system',
        mode,
        hardDeletePolicy: policy,
        target: {
          subjects,
          verifiedIdentifiers: normalizedIdentifiers,
        },
      },
    )

    if (!preflight.canApply || !input.run.planHash || preflight.planDigest !== input.run.planHash) {
      const effectsUncertain = checkpoint.effectsStarted === true
      const preflightHasCoverageUnknown =
        hasCoverageGap || preflight.blockers.some((blocker) => blocker.reason === 'coverage_unknown')
      return {
        status: effectsUncertain ? 'incomplete' : 'refused',
        items: orderedItemArray(),
        checkpoint,
        scrubbedSubjectRequest: effectsUncertain ? null : scrubSubjectRequestPii(input.subjectRequest),
        report: null,
        reportExpiresAt: effectsUncertain ? erasureReportExpiry(config, nowFn()) : null,
        blockers: preflight.blockers,
        errorCode: preflightHasCoverageUnknown
          ? 'coverage_unknown'
          : preflight.canApply
            ? 'plan_stale'
            : 'erasure_refused_preflight',
        totals: { deleted: 0, anonymized: 0, retained: 0, files: 0, records: 0 },
      }
    }
  }

  if (!hasCoverageGap && deps.beginEffects && !await deps.beginEffects(checkpoint)) {
    return {
      status: 'cancelled',
      items: orderedItemArray(),
      checkpoint,
      scrubbedSubjectRequest: scrubSubjectRequestPii(input.subjectRequest),
      report: null,
      reportExpiresAt: null,
      blockers: [],
      errorCode: null,
      totals: summarizeTotals(orderedItemArray(), checkpoint),
    }
  }

  let completedClasses = 0
  const totalClasses = allOrdered.length
  const leaseToken = input.run.leaseId ?? input.run.id
  const ownerExecution = (receiptId: string): PrivacyEraseExecutionContext => ({
    runId: input.run.id,
    receiptId,
    leaseToken,
    withReceipt: deps.ownerReceiptTransaction?.(receiptId),
  })

  const persistProgress = async (currentClass: string) => {
    await deps.onCheckpoint?.({
      checkpoint,
      items: orderedItemArray(),
      progress: { done: completedClasses, total: totalClasses, currentClass },
    })
  }

  const runtimeBlockers: SubjectErasurePreviewBlocker[] = [...coverageBlockers]
  const recordBlockers = (
    dataClass: RegisteredPrivacyClass,
    blockers: ReadonlyArray<Omit<SubjectErasurePreviewBlocker, 'classId' | 'moduleId'>>,
  ) => {
    runtimeBlockers.push(...blockers.map((blocker) => ({
      ...blocker,
      classId: dataClass.id,
      moduleId: dataClass.moduleId,
    })))
  }

  // Step 2: lockSubject on root handlers before any domain mutation (skipped when coverage is unknown)
  lockRoots: for (const dataClass of hasCoverageGap ? [] : ordered.roots) {
    const handler = getAnyHandler(dataClass)
    if (!handler || typeof handler.lockSubject !== 'function') continue
    const matching = subjects.filter((s) => dataClass.subjectKinds.includes(s.kind))
    for (const subject of matching) {
      if (hasSubject(checkpoint.lockedSubjects, subject)) continue
      try {
        const result = await handler.lockSubject(
          { scope, subject, lookup },
          ownerExecution(`${input.run.id}:lock:${dataClass.id}:${subject.kind}:${subject.id}`),
        )
        if (result.blockers?.length) {
          recordBlockers(dataClass, result.blockers)
          const item = itemStates.get(strategyIdForClass(dataClass.id))!
          item.status = 'incomplete'
          item.errorCode = 'erasure_live_blocker'
          await persistProgress(dataClass.id)
          break lockRoots
        }
        if (!result.locked) continue
        checkpoint.lockedSubjects.push({ kind: subject.kind, id: subject.id })
        await persistProgress(dataClass.id)
      } catch (error) {
        logger.error('Failed to lock subject before erasure', { err: error, runId: input.run.id, classId: dataClass.id })
        getTelemetryRuntime()?.reportError(error, {
          module: 'data_exit',
          code: 'data_exit.erasure_lock_failed',
          attributes: { classId: dataClass.id },
        })
        const item = itemStates.get(strategyIdForClass(dataClass.id))!
        item.status = 'failed'
        item.errorCode = 'lock_subject_failed'
        await persistProgress(dataClass.id)
        const items = orderedItemArray()
        return {
          status: 'incomplete',
          items,
          checkpoint,
          scrubbedSubjectRequest: null,
          report: null,
          reportExpiresAt: erasureReportExpiry(config, nowFn()),
          blockers: [],
          errorCode: 'lock_subject_failed',
          totals: summarizeTotals(items, checkpoint),
        }
      }
    }
  }

  const runDomainClass = async (
    dataClass: RegisteredPrivacyClass,
    phase: 'dependant' | 'root',
  ): Promise<{ failed: boolean }> => {
    const item = itemStates.get(strategyIdForClass(dataClass.id))!
    if (item.status === 'done' && !item.erasureCheckpoint.pending) {
      completedClasses += 1
      return { failed: false }
    }

    const matchingSubjects = subjects.filter((s) => dataClass.subjectKinds.includes(s.kind))
    const matchesByIdentifier =
      subjects.length === 0 &&
      normalizedIdentifiers.length > 0 &&
      (dataClass.identifierKinds ?? []).some((kind) => requestedIdKinds.has(kind))
    const forceEvaluate =
      dataClass.alwaysEvaluateOnErasure === true &&
      (subjects.length > 0 || normalizedIdentifiers.length > 0)

    if (matchingSubjects.length === 0 && !matchesByIdentifier && !forceEvaluate) {
      item.status = 'skipped'
      completedClasses += 1
      return { failed: false }
    }

    const eraseHandler = getEraseHandler(dataClass)
    if (!eraseHandler) {
      item.status = 'done'
      completedClasses += 1
      return { failed: false }
    }

    const supportedModes = getSupportedEraseModes(dataClass)
    const workUnits: Array<{ key: string; subject?: PrivacySubject }> =
      matchingSubjects.length > 0
        ? matchingSubjects.map((s) => ({ key: `${s.kind}:${s.id}`, subject: s }))
        : [{ key: 'identifier_only', subject: undefined }]

    item.status = 'running'
    item.errorCode = null
    item.erasureCheckpoint.completedSubjects ??= []
    let hadPending = false

    for (const unit of workUnits) {
      if (item.erasureCheckpoint.completedSubjects.includes(unit.key) && !item.erasureCheckpoint.pending) {
        continue
      }

      let effectiveMode: PrivacyEraseMode = mode
      if (
        phase === 'root' &&
        mode === 'hard_delete' &&
        policy === 'fallback_anonymize' &&
        unit.subject &&
        hasSubject(checkpoint.escalatedSubjects, unit.subject)
      ) {
        effectiveMode = 'anonymize'
      } else if (!supportedModes.includes(effectiveMode)) {
        if (effectiveMode === 'hard_delete' && policy === 'fallback_anonymize' && supportedModes.includes('anonymize')) {
          effectiveMode = 'anonymize'
        } else {
          item.erasureCheckpoint.completedSubjects.push(unit.key)
          continue
        }
      }

      try {
        const result = await eraseHandler.eraseSubject(
          { scope, subject: unit.subject, lookup },
          {
            dryRun: false,
            mode: effectiveMode,
            fallbackToAnonymize: policy === 'fallback_anonymize',
            classId: dataClass.id,
            execution: ownerExecution(`${input.run.id}:${dataClass.id}:${unit.key}`),
            previousPending: item.erasureCheckpoint.pending ?? null,
          },
        )

        item.erasureCheckpoint.deleted += result.deleted
        item.erasureCheckpoint.anonymized += result.anonymized
        if (result.retained?.length) {
          const sanitized = sanitizeRetainedEntries(result.retained)
          item.erasureCheckpoint.retained.push(...sanitized)
          for (const entry of sanitized) {
            if (phase === 'dependant' && entry.requiresRootRef) {
              if (!hasSubject(checkpoint.escalatedSubjects, entry.requiresRootRef)) {
                checkpoint.escalatedSubjects.push({
                  kind: entry.requiresRootRef.kind,
                  id: entry.requiresRootRef.id,
                })
              }
            }
          }
        }
        item.erasureCheckpoint.tableBreakdown = mergeBreakdown(
          item.erasureCheckpoint.tableBreakdown,
          result.tableBreakdown,
        )
        if (result.touched?.length) {
          checkpoint.touchedRefs = dedupeRefs([
            ...checkpoint.touchedRefs,
            ...normalizeErasureRefs(result.touched, fallbackOrgId),
          ])
        }
        if (result.deletedRefs?.length) {
          checkpoint.deletedRefs = dedupeRefs([
            ...checkpoint.deletedRefs,
            ...normalizeErasureRefs(result.deletedRefs, fallbackOrgId),
          ])
        }
        if (result.anonymizedRefs?.length) {
          checkpoint.anonymizedRefs = dedupeRefs([
            ...checkpoint.anonymizedRefs,
            ...normalizeErasureRefs(result.anonymizedRefs, fallbackOrgId),
          ])
        }
        if (result.attachmentOwnerRefs?.length) {
          checkpoint.attachmentOwnerRefs = dedupeRefs([
            ...(checkpoint.attachmentOwnerRefs ?? []),
            ...normalizeErasureRefs(result.attachmentOwnerRefs, fallbackOrgId),
          ])
        }
        if (result.filesToDelete?.length) {
          const mergedFiles = new Set([...checkpoint.filesToDelete, ...result.filesToDelete])
          checkpoint.filesToDelete = Array.from(mergedFiles).sort((a, b) => a.localeCompare(b))
          item.filesDone += result.filesToDelete.length
        }

        if (
          result.deleted > 0 ||
          result.anonymized > 0 ||
          (result.touched?.length ?? 0) > 0 ||
          (result.attachmentOwnerRefs?.length ?? 0) > 0 ||
          (result.filesToDelete?.length ?? 0) > 0
        ) {
          checkpoint.domainEffectsCommitted = true
          checkpoint.receiptWatermark += 1
        }

        item.recordsDone = item.erasureCheckpoint.deleted + item.erasureCheckpoint.anonymized
        if (result.blockers?.length) {
          recordBlockers(dataClass, result.blockers)
          item.erasureCheckpoint.pending = result.pending ?? null
          item.status = 'incomplete'
          item.errorCode = 'erasure_live_blocker'
          await persistProgress(dataClass.id)
          return { failed: true }
        }
        if (result.pending) {
          hadPending = true
          item.erasureCheckpoint.pending = result.pending
        } else {
          item.erasureCheckpoint.pending = null
          if (!item.erasureCheckpoint.completedSubjects.includes(unit.key)) {
            item.erasureCheckpoint.completedSubjects.push(unit.key)
          }
        }
      } catch (error) {
        logger.error('Domain privacy erasure driver failed', {
          err: error,
          runId: input.run.id,
          classId: dataClass.id,
          phase,
        })
        getTelemetryRuntime()?.reportError(error, {
          module: 'data_exit',
          code: 'data_exit.erasure_driver_failed',
          attributes: { classId: dataClass.id, phase },
        })
        item.status = 'failed'
        item.errorCode = error instanceof Error ? error.message.slice(0, 120) : 'driver_failed'
        await persistProgress(dataClass.id)
        return { failed: true }
      }
    }

    item.status = hadPending ? 'incomplete' : 'done'
    completedClasses += 1
    await persistProgress(dataClass.id)
    return { failed: false }
  }

  // Step 3: dependant drivers in deterministic order
  let dependantFailed = runtimeBlockers.length > 0
  for (const dataClass of ordered.dependants) {
    if (dependantFailed) break
    const outcome = await runDomainClass(dataClass, 'dependant')
    if (outcome.failed) dependantFailed = true
  }

  // Step 4: root drivers (ONLY if no dependant failed — keeps FK links intact for retry)
  if (!dependantFailed) {
    for (const dataClass of ordered.roots) {
      const outcome = await runDomainClass(dataClass, 'root')
      if (outcome.failed) break
    }
  }

  const domainBlocked = runtimeBlockers.length > 0
  const hasCoverageUnknownBlocker =
    hasCoverageGap || runtimeBlockers.some((blocker) => blocker.reason === 'coverage_unknown')
  if (
    domainBlocked &&
    !hasOwnerReceipts &&
    !checkpoint.domainEffectsCommitted &&
    checkpoint.lockedSubjects.length === 0 &&
    !input.existingCheckpoint?.effectsStarted
  ) {
    const items = orderedItemArray()
    return {
      status: 'refused',
      items,
      checkpoint,
      scrubbedSubjectRequest: scrubSubjectRequestPii(input.subjectRequest),
      report: null,
      reportExpiresAt: null,
      blockers: runtimeBlockers,
      errorCode: hasCoverageUnknownBlocker ? 'coverage_unknown' : 'erasure_live_blocker',
      totals: summarizeTotals(items, checkpoint),
    }
  }

  // Step 5: post_erase drivers (ALWAYS run for already-committed refs/files!)
  const canonicalSubjectKinds = getCanonicalSubjectKinds(input.registry)
  const canonicalPostSubjects = domainBlocked
    ? []
    : subjects.filter((subject) => canonicalSubjectKinds.has(subject.kind))
  const postContext: PrivacyPostEraseContext = {
    scope,
    mode,
    subjects: canonicalPostSubjects,
    touchedRefs: checkpoint.touchedRefs,
    deletedRefs: checkpoint.deletedRefs,
    anonymizedRefs: checkpoint.anonymizedRefs,
    attachmentOwnerRefs: checkpoint.attachmentOwnerRefs ?? [],
    filesToDelete: checkpoint.filesToDelete,
  }

  let allPostEraseDone = true
  for (const dataClass of ordered.postErase) {
    if (domainBlocked && !checkpoint.domainEffectsCommitted) break
    const item = itemStates.get(strategyIdForClass(dataClass.id))!
    const needsRun =
      item.status !== 'done' ||
      Boolean(item.erasureCheckpoint.pending) ||
      checkpoint.cleanupWatermark < checkpoint.receiptWatermark

    if (!needsRun) {
      completedClasses += 1
      continue
    }

    const postHandler = getPostHandler(dataClass)
    if (!postHandler) {
      item.status = 'skipped'
      completedClasses += 1
      continue
    }

    item.status = 'running'
    item.errorCode = null
    try {
      const classPostContext: PrivacyPostEraseContext = {
        ...postContext,
        subjects:
          dataClass.subjectKinds.length > 0
            ? canonicalPostSubjects.filter((subject) => dataClass.subjectKinds.includes(subject.kind))
            : canonicalPostSubjects,
      }
      const result = await postHandler.postErase(classPostContext, {
        dryRun: false,
        mode,
        fallbackToAnonymize: policy === 'fallback_anonymize',
        classId: dataClass.id,
        execution: {
          runId: input.run.id,
          receiptId: `${input.run.id}:post:${dataClass.id}:w${checkpoint.receiptWatermark}`,
          leaseToken,
        },
        previousPending: item.erasureCheckpoint.pending ?? null,
      })

      item.erasureCheckpoint.deleted += result.deleted
      item.erasureCheckpoint.anonymized += result.anonymized
      if (result.retained?.length) {
        item.erasureCheckpoint.retained.push(...sanitizeRetainedEntries(result.retained))
      }
      item.erasureCheckpoint.tableBreakdown = mergeBreakdown(
        item.erasureCheckpoint.tableBreakdown,
        result.tableBreakdown,
      )
      item.recordsDone = item.erasureCheckpoint.deleted + item.erasureCheckpoint.anonymized
      item.erasureCheckpoint.pending = result.pending ?? null
      if (result.blockers?.length) {
        recordBlockers(dataClass, result.blockers)
        item.errorCode = 'erasure_live_blocker'
      }
      item.status = result.pending || result.blockers?.length ? 'incomplete' : 'done'
      if (item.status !== 'done') allPostEraseDone = false
    } catch (error) {
      logger.error('Post-erase driver failed', {
        err: error,
        runId: input.run.id,
        classId: dataClass.id,
      })
      getTelemetryRuntime()?.reportError(error, {
        module: 'data_exit',
        code: 'data_exit.post_erase_driver_failed',
        attributes: { classId: dataClass.id },
      })
      item.status = 'incomplete'
      item.errorCode = error instanceof Error ? error.message.slice(0, 120) : 'post_erase_failed'
      allPostEraseDone = false
    }

    completedClasses += 1
    await persistProgress(dataClass.id)
  }

  if (allPostEraseDone && !domainBlocked) {
    checkpoint.cleanupWatermark = checkpoint.receiptWatermark
  }

  // Step 6: Terminal decision + minimized Erasure Certificate
  const items = orderedItemArray()
  const finishedAt = nowFn()
  const reportExpiresAt = erasureReportExpiry(config, finishedAt)
  const hasUnfinished = items.some(
    (item) => item.status === 'failed' || item.status === 'incomplete' || item.status === 'queued',
  )
  const totals = summarizeTotals(items, checkpoint)

  if (hasUnfinished || hasCoverageGap || runtimeBlockers.length > 0) {
    const hasCoverageUnknownFinal =
      hasCoverageGap || runtimeBlockers.some((blocker) => blocker.reason === 'coverage_unknown')
    return {
      status: 'incomplete',
      items,
      checkpoint,
      scrubbedSubjectRequest: null,
      report: null,
      reportExpiresAt,
      blockers: runtimeBlockers,
      errorCode: hasCoverageUnknownFinal
        ? 'coverage_unknown'
        : runtimeBlockers.length > 0
          ? 'erasure_live_blocker'
          : 'erasure_incomplete',
      totals,
    }
  }

  const report = buildMinimizedErasureReport({
    run: input.run,
    via,
    finishedAt,
    subjects,
    escalatedSubjects: checkpoint.escalatedSubjects,
    identifierKinds,
    items,
    filesDeleted: checkpoint.filesToDelete.length,
    notCovered: input.registry.notCovered,
  })

  return {
    status: 'completed',
    items,
    checkpoint,
    scrubbedSubjectRequest: scrubSubjectRequestPii(input.subjectRequest),
    report,
    reportExpiresAt,
    blockers: [],
    errorCode: null,
    totals,
  }
}

function summarizeTotals(
  items: readonly ErasureItemExecutionState[],
  checkpoint: DataExitErasureCheckpoint,
) {
  const deleted = items.reduce((acc, item) => acc + item.erasureCheckpoint.deleted, 0)
  const anonymized = items.reduce((acc, item) => acc + item.erasureCheckpoint.anonymized, 0)
  const retained = items.reduce(
    (acc, item) => acc + item.erasureCheckpoint.retained.reduce((rAcc, r) => rAcc + r.count, 0),
    0,
  )
  return {
    deleted,
    anonymized,
    retained,
    files: checkpoint.filesToDelete.length,
    records: deleted + anonymized,
  }
}
