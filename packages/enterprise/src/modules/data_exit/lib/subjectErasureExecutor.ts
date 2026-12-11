import type { AwilixContainer } from 'awilix'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  normalizePrivacyIdentifier,
  type PrivacyEraseBlocker,
  type PrivacyEraseMode,
  type PrivacyErasePhase,
  type PrivacyEraseTableBreakdown,
  type PrivacyErasureRecordRef,
  type PrivacyHardDeletePolicy,
  type PrivacyHandler,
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
  DataExitErasureReportClass,
  DataExitRun,
  DataExitRunItem,
  DataExitRunItemErasureCheckpoint,
  DataExitSubjectRequest,
} from '../data/entities'
import { erasureReportExpiry, resolveDataExitConfig, type DataExitRuntimeConfig } from './config'
import type { DataExitItemStatus } from './constants'
import {
  canonicalJson,
  previewSubjectErasure,
  sha256Hex,
} from './subjectErasurePlanner'
import {
  getEffectiveErasePhase,
  getOrderedErasureClasses,
  getSupportedEraseModes,
  resolveAnyPrivacyHandler,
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
  status: 'completed' | 'incomplete' | 'refused'
  items: ErasureItemExecutionState[]
  checkpoint: DataExitErasureCheckpoint
  scrubbedSubjectRequest: DataExitSubjectRequest | null
  report: DataExitErasureReport | null
  reportExpiresAt: Date | null
  blockers: PrivacyEraseBlocker[]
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
  resolveHandler?: (dataClass: RegisteredPrivacyClass) => PrivacyHandler | null
  now?: () => Date
  config?: DataExitRuntimeConfig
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
    reason: entry.reason,
    count: entry.count,
    ...(entry.retainedUntil !== undefined ? { retainedUntil: entry.retainedUntil } : {}),
    ...(entry.requiresSurvivingRoot !== undefined
      ? { requiresSurvivingRoot: entry.requiresSurvivingRoot }
      : {}),
    ...(entry.subject ? { subject: { kind: entry.subject.kind, id: entry.subject.id } } : {}),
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
  identifierKinds: string[]
  items: readonly ErasureItemExecutionState[]
  notCovered: NotCoveredModuleEntry[]
}): DataExitErasureReport {
  const mode: PrivacyEraseMode = input.run.kind === 'subject_delete' ? 'hard_delete' : 'anonymize'
  const policy: PrivacyHardDeletePolicy = input.run.erasurePolicy ?? 'strict'
  const classes: DataExitErasureReportClass[] = input.items.map((item) => ({
    classId: item.classId,
    moduleId: item.moduleId,
    erasePhase: item.erasePhase,
    status: item.status,
    deleted: item.erasureCheckpoint.deleted,
    anonymized: item.erasureCheckpoint.anonymized,
    retained: sanitizeRetainedEntries(item.erasureCheckpoint.retained),
    tableBreakdown: item.erasureCheckpoint.tableBreakdown,
  }))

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
    identifierKinds: [...input.identifierKinds].sort((a, b) => a.localeCompare(b)),
    classes,
    notCovered: input.notCovered,
    knownLimits: [...ERASURE_KNOWN_LIMITS],
    backupRestoreNotice: ERASURE_BACKUP_RESTORE_NOTICE,
  }

  return {
    ...base,
    certificateSha256: computeCertificateSha256(base),
  }
}

function defaultCheckpoint(): DataExitErasureCheckpoint {
  return {
    version: 1,
    domainEffectsCommitted: false,
    lockedSubjects: [],
    touchedRefs: [],
    deletedRefs: [],
    anonymizedRefs: [],
    filesToDelete: [],
    receiptWatermark: 0,
    postEraseWatermark: 0,
    subjectsRequiringSurvivingRoot: [],
  }
}

function defaultItemCheckpoint(dataClass: RegisteredPrivacyClass): DataExitRunItemErasureCheckpoint {
  return {
    version: 1,
    classId: dataClass.id,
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
    const key = `${ref.entityId}\0${ref.recordId}\0${ref.organizationId ?? ''}`
    if (!seen.has(key)) seen.set(key, ref)
  }
  return Array.from(seen.values())
}

function mergeBreakdown(
  existing: PrivacyEraseTableBreakdown[],
  incoming: PrivacyEraseTableBreakdown[] | undefined,
): PrivacyEraseTableBreakdown[] {
  if (!incoming || incoming.length === 0) return existing
  const map = new Map<string, PrivacyEraseTableBreakdown>(existing.map((e) => [e.table, { ...e }]))
  for (const entry of incoming) {
    const prev = map.get(entry.table)
    if (!prev) {
      map.set(entry.table, { ...entry })
    } else {
      prev.deleted = (prev.deleted ?? 0) + (entry.deleted ?? 0)
      prev.anonymized = (prev.anonymized ?? 0) + (entry.anonymized ?? 0)
      prev.retained = (prev.retained ?? 0) + (entry.retained ?? 0)
      prev.files = (prev.files ?? 0) + (entry.files ?? 0)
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
  const mode: PrivacyEraseMode = input.run.kind === 'subject_delete' ? 'hard_delete' : 'anonymize'
  const policy: PrivacyHardDeletePolicy = input.run.erasurePolicy ?? 'strict'
  const scope: PrivacyScope = {
    tenantId: input.run.tenantId,
    organizationId: input.run.organizationId ?? null,
  }

  const subjects: PrivacySubject[] = (input.subjectRequest?.subjects ?? []).map((s) => ({
    kind: s.kind,
    id: s.id,
  }))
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
        ...defaultCheckpoint(),
        ...input.existingCheckpoint,
        lockedSubjects: [...(input.existingCheckpoint.lockedSubjects ?? [])],
        touchedRefs: [...(input.existingCheckpoint.touchedRefs ?? [])],
        deletedRefs: [...(input.existingCheckpoint.deletedRefs ?? [])],
        anonymizedRefs: [...(input.existingCheckpoint.anonymizedRefs ?? [])],
        filesToDelete: [...(input.existingCheckpoint.filesToDelete ?? [])],
        subjectsRequiringSurvivingRoot: [...(input.existingCheckpoint.subjectsRequiringSurvivingRoot ?? [])],
      }
    : defaultCheckpoint()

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

  const getAnyHandler = (dc: RegisteredPrivacyClass): PrivacyHandler | null =>
    deps.resolveHandler ? deps.resolveHandler(dc) : resolveAnyPrivacyHandler(deps.container, dc)
  const getEraseHandler = (dc: RegisteredPrivacyClass) => {
    if (deps.resolveHandler) {
      const h = deps.resolveHandler(dc)
      if (!h || typeof h.eraseSubject !== 'function') return null
      if (dc.capabilities && !dc.capabilities.includes('erase')) return null
      return h
    }
    return resolveErasureHandler(deps.container, dc)
  }
  const getPostHandler = (dc: RegisteredPrivacyClass) => {
    if (deps.resolveHandler) {
      const h = deps.resolveHandler(dc)
      if (!h || typeof h.postErase !== 'function') return null
      if (dc.capabilities && !dc.capabilities.includes('post_erase')) return null
      return h
    }
    return resolvePostEraseHandler(deps.container, dc)
  }

  // Step 1: Pre-flight dry-run recheck (TOCTOU protection) before ANY lock or write
  if (!checkpoint.domainEffectsCommitted) {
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

    if (!preflight.canApply) {
      return {
        status: 'refused',
        items: orderedItemArray(),
        checkpoint,
        scrubbedSubjectRequest: scrubSubjectRequestPii(input.subjectRequest),
        report: null,
        reportExpiresAt: null,
        blockers: preflight.blockers,
        errorCode: 'erasure_refused_preflight',
        totals: { deleted: 0, anonymized: 0, retained: 0, files: 0, records: 0 },
      }
    }
  }

  let completedClasses = 0
  const totalClasses = allOrdered.length

  const persistProgress = async (currentClass: string) => {
    await deps.onCheckpoint?.({
      checkpoint,
      items: orderedItemArray(),
      progress: { done: completedClasses, total: totalClasses, currentClass },
    })
  }

  // Step 2: lockSubject on root handlers before any domain mutation
  for (const dataClass of ordered.roots) {
    const handler = getAnyHandler(dataClass)
    if (!handler || typeof handler.lockSubject !== 'function') continue
    const matching = subjects.filter((s) => dataClass.subjectKinds.includes(s.kind))
    for (const subject of matching) {
      const lockKey = `${subject.kind}:${subject.id}`
      if (checkpoint.lockedSubjects.includes(lockKey)) continue
      try {
        await handler.lockSubject(
          { scope, subject, lookup },
          {
            dryRun: false,
            mode,
            hardDeletePolicy: policy,
            classId: dataClass.id,
            execution: {
              runId: input.run.id,
              receiptId: `${input.run.id}:lock:${dataClass.id}:${lockKey}`,
            },
          },
        )
        checkpoint.lockedSubjects.push(lockKey)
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

    if (matchingSubjects.length === 0 && !matchesByIdentifier) {
      item.status = 'skipped'
      completedClasses += 1
      return { failed: false }
    }

    const eraseHandler = getEraseHandler(dataClass)
    if (!eraseHandler) {
      // Verified zero match during preflight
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
        checkpoint.subjectsRequiringSurvivingRoot.includes(unit.key)
      ) {
        effectiveMode = 'anonymize'
      } else if (!supportedModes.includes(effectiveMode)) {
        if (effectiveMode === 'hard_delete' && policy === 'fallback_anonymize' && supportedModes.includes('anonymize')) {
          effectiveMode = 'anonymize'
        } else {
          // Pre-flight already confirmed zero rows for this unsupported class
          item.erasureCheckpoint.completedSubjects.push(unit.key)
          continue
        }
      }

      try {
        const result = await eraseHandler.eraseSubject!(
          { scope, subject: unit.subject, lookup },
          {
            dryRun: false,
            mode: effectiveMode,
            hardDeletePolicy: policy,
            classId: dataClass.id,
            execution: {
              runId: input.run.id,
              receiptId: `${input.run.id}:${dataClass.id}:${unit.key}`,
              pending: item.erasureCheckpoint.pending ?? null,
            },
          },
        )

        item.erasureCheckpoint.deleted += result.deleted
        item.erasureCheckpoint.anonymized += result.anonymized
        if (result.retained?.length) {
          item.erasureCheckpoint.retained.push(...sanitizeRetainedEntries(result.retained))
          for (const entry of result.retained) {
            if (phase === 'dependant' && entry.requiresSurvivingRoot) {
              const target = entry.subject ?? unit.subject
              if (target) {
                const targetKey = `${target.kind}:${target.id}`
                if (!checkpoint.subjectsRequiringSurvivingRoot.includes(targetKey)) {
                  checkpoint.subjectsRequiringSurvivingRoot.push(targetKey)
                }
              }
            }
          }
        }
        item.erasureCheckpoint.tableBreakdown = mergeBreakdown(
          item.erasureCheckpoint.tableBreakdown,
          result.tableBreakdown,
        )
        if (result.touched?.length) {
          checkpoint.touchedRefs = dedupeRefs([...checkpoint.touchedRefs, ...result.touched])
        }
        if (result.deletedRefs?.length) {
          checkpoint.deletedRefs = dedupeRefs([...checkpoint.deletedRefs, ...result.deletedRefs])
        }
        if (result.anonymizedRefs?.length) {
          checkpoint.anonymizedRefs = dedupeRefs([...checkpoint.anonymizedRefs, ...result.anonymizedRefs])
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
          (result.filesToDelete?.length ?? 0) > 0
        ) {
          checkpoint.domainEffectsCommitted = true
          checkpoint.receiptWatermark += 1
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
        item.recordsDone = item.erasureCheckpoint.deleted + item.erasureCheckpoint.anonymized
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
  let dependantFailed = false
  for (const dataClass of ordered.dependants) {
    if (dependantFailed) break
    const outcome = await runDomainClass(dataClass, 'dependant')
    if (outcome.failed) dependantFailed = true
  }

  // Step 4: root drivers (ONLY if no dependant failed — keeps FK links intact for retry)
  if (!dependantFailed) {
    for (const dataClass of ordered.roots) {
      await runDomainClass(dataClass, 'root')
    }
  }

  // Step 5: post_erase drivers (ALWAYS run for already-committed refs/files!)
  const postContext: PrivacyPostEraseContext = {
    scope,
    mode,
    hardDeletePolicy: policy,
    touchedRefs: checkpoint.touchedRefs,
    deletedRefs: checkpoint.deletedRefs,
    anonymizedRefs: checkpoint.anonymizedRefs,
    filesToDelete: checkpoint.filesToDelete,
  }

  let allPostEraseDone = true
  for (const dataClass of ordered.postErase) {
    const item = itemStates.get(strategyIdForClass(dataClass.id))!
    const needsRun =
      item.status !== 'done' ||
      Boolean(item.erasureCheckpoint.pending) ||
      checkpoint.postEraseWatermark < checkpoint.receiptWatermark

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
      const result = await postHandler.postErase(postContext, {
        dryRun: false,
        mode,
        hardDeletePolicy: policy,
        classId: dataClass.id,
        execution: {
          runId: input.run.id,
          receiptId: `${input.run.id}:post:${dataClass.id}:w${checkpoint.receiptWatermark}`,
          pending: item.erasureCheckpoint.pending ?? null,
        },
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
      item.status = result.pending ? 'incomplete' : 'done'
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

  if (allPostEraseDone) {
    checkpoint.postEraseWatermark = checkpoint.receiptWatermark
  }

  // Step 6: Terminal decision + minimized Erasure Certificate
  const items = orderedItemArray()
  const finishedAt = nowFn()
  const reportExpiresAt = erasureReportExpiry(config, finishedAt)
  const hasUnfinished = items.some(
    (item) => item.status === 'failed' || item.status === 'incomplete' || item.status === 'queued',
  )
  const totals = summarizeTotals(items, checkpoint)

  if (hasUnfinished) {
    return {
      status: 'incomplete',
      items,
      checkpoint,
      scrubbedSubjectRequest: null,
      report: null,
      reportExpiresAt,
      blockers: [],
      errorCode: 'erasure_incomplete',
      totals,
    }
  }

  const report = buildMinimizedErasureReport({
    run: input.run,
    via: input.via ?? 'api',
    finishedAt,
    subjects,
    identifierKinds,
    items,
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
