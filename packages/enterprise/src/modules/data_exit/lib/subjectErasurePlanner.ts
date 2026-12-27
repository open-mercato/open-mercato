import crypto from 'node:crypto'
import type { AwilixContainer } from 'awilix'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  normalizePrivacyIdentifier,
  type PrivacyEraseBlocker,
  type PrivacyEraseMode,
  type PrivacyErasePhase,
  type PrivacyEraseTableBreakdown,
  type PrivacyErasureHandler,
  type PrivacyErasureRecordRef,
  type PrivacyHardDeletePolicy,
  type PrivacyIdentifier,
  type PrivacyIdentifierNormalizeMode,
  type PrivacyLookup,
  type PrivacyPostEraseContext,
  type PrivacyPostEraseHandler,
  type PrivacyRecordRef,
  type PrivacyRetainedEntry,
  type PrivacyScope,
  type PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import { DATA_EXIT_ERASURE_PLAN_TTL_MS } from './constants'
import {
  assertKnownSubjectKinds,
  getCanonicalSubjectKinds,
  getEffectiveErasePhase,
  getOrderedErasureClasses,
  getSupportedEraseModes,
  resolveAnyPrivacyHandler,
  resolveErasureHandler,
  resolvePostEraseHandler,
  type NotCoveredModuleEntry,
  type PrivacyOperationHandler,
  type RegisteredPrivacyClass,
  type SubjectPrivacyCoverageStatus,
  type SubjectPrivacyRegistry,
} from './subjectRegistry'
import { resolveSubjects } from './subjectResolver'
import { DataExitError } from './tableJsonExporter'

const logger = createLogger('data_exit').child({ component: 'subject-erasure-planner' })

export type ErasureTargetInput = {
  subjects?: PrivacySubject[]
  verifiedIdentifiers?: PrivacyIdentifier[]
}

export type SubjectErasurePreviewBlocker = PrivacyEraseBlocker & {
  classId: string
  moduleId: string
}

export type SubjectErasurePreviewClassStatus = 'ready' | 'blocked' | 'zero_match' | 'unsupported'

export type SubjectErasurePreviewClass = {
  classId: string
  moduleId: string
  erasePhase: PrivacyErasePhase
  tables: string[]
  supportedModes: PrivacyEraseMode[]
  deleted: number
  anonymized: number
  retained: PrivacyRetainedEntry[]
  filesToDelete: number
  blockers: SubjectErasurePreviewBlocker[]
  tableBreakdown: PrivacyEraseTableBreakdown[]
  status: SubjectErasurePreviewClassStatus
}

export type SubjectErasurePreviewTotals = {
  deleted: number
  anonymized: number
  retained: number
  blockers: number
  filesToDelete: number
}

export type SubjectErasurePreviewResult = {
  previewId: string
  planHash: string
  planDigest: string
  expiresAt: string
  mode: PrivacyEraseMode
  hardDeletePolicy: PrivacyHardDeletePolicy
  canApply: boolean
  classes: SubjectErasurePreviewClass[]
  totals: SubjectErasurePreviewTotals
  blockers: SubjectErasurePreviewBlocker[]
  notCovered: NotCoveredModuleEntry[]
  subjectKeys: string[]
  confirmationPhrase: string
}

export type BatchSubjectErasurePreviewItem = {
  subject: PrivacySubject
  subjectKey: string
  canApply: boolean
  planHash: string
  planDigest: string
  totals: SubjectErasurePreviewTotals
  blockers: SubjectErasurePreviewBlocker[]
  classes: SubjectErasurePreviewClass[]
}

export type BatchSubjectErasurePreviewResult = {
  previewId: string
  planHash: string
  expiresAt: string
  mode: PrivacyEraseMode
  hardDeletePolicy: PrivacyHardDeletePolicy
  confirmationPhrase: string
  eligibleCount: number
  blockedCount: number
  notCovered: NotCoveredModuleEntry[]
  items: BatchSubjectErasurePreviewItem[]
}

export type PlanHashPurpose = 'submit' | 'approve' | 'batch' | 'export'

export type PlanHashPayload = {
  v: 1
  purpose: PlanHashPurpose
  digest: string
  tenantId: string
  organizationId: string | null
  actorUserId: string
  runId?: string
  mode: PrivacyEraseMode
  hardDeletePolicy: PrivacyHardDeletePolicy
  subjectKeys: string[]
  batchItems?: Array<{ subjectKey: string; digest: string; canApply: boolean }>
  exp: number
}

export type PlanHashVerifyResult =
  | { ok: true; payload: PlanHashPayload }
  | { ok: false; reason: 'invalid' | 'expired' | 'mismatch' }

export type SubjectErasurePlannerDeps = {
  container: AwilixContainer
  registry: SubjectPrivacyRegistry
  resolveHandler?: (dataClass: RegisteredPrivacyClass) => PrivacyOperationHandler | null
  now?: () => Date
  secret?: string
}

let ephemeralDevSigningKey: Buffer | null = null

function resolveSigningKey(override?: string): Buffer {
  const raw =
    override ||
    process.env.DATA_EXIT_PLAN_SECRET ||
    process.env.AUTH_SECRET ||
    process.env.JWT_SECRET ||
    process.env.NEXTAUTH_SECRET ||
    process.env.TENANT_DATA_ENCRYPTION_KEY
  if (raw) {
    return crypto.createHash('sha256').update(raw).digest()
  }
  if (process.env.NODE_ENV === 'production') {
    throw new DataExitError('plan_signing_key_unconfigured')
  }
  if (!ephemeralDevSigningKey) {
    ephemeralDevSigningKey = crypto.randomBytes(32)
  }
  return ephemeralDevSigningKey
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj)
    .filter((key) => obj[key] !== undefined)
    .sort((a, b) => a.localeCompare(b))
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`).join(',')}}`
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex')
}

export function subjectKeyOf(subject: Pick<PrivacySubject, 'kind' | 'id'>): string {
  return `subject:${subject.kind}:${subject.id}`
}

export function identifierHashKeyOf(tenantId: string, identifier: PrivacyIdentifier): string {
  const hash = sha256Hex(`${tenantId}\0${identifier.kind}\0${identifier.value}`)
  return `idhash:${identifier.kind}:${hash}`
}

export function buildCanonicalSubjectKeys(input: {
  tenantId: string
  subjects?: PrivacySubject[]
  verifiedIdentifiers?: PrivacyIdentifier[]
  normalizeModes?: Map<string, PrivacyIdentifierNormalizeMode>
}): string[] {
  const keys = new Set<string>()
  for (const subject of input.subjects ?? []) {
    keys.add(subjectKeyOf(subject))
  }
  for (const identifier of input.verifiedIdentifiers ?? []) {
    const normalized = input.normalizeModes
      ? normalizePrivacyIdentifier(identifier, input.normalizeModes)
      : { kind: identifier.kind, value: identifier.value.trim() }
    if (normalized.value.length > 0) {
      keys.add(identifierHashKeyOf(input.tenantId, normalized))
    }
  }
  return Array.from(keys).sort((a, b) => a.localeCompare(b))
}

export function buildErasureConfirmationPhrase(input: {
  mode: PrivacyEraseMode
  subjectCount: number
  identifierCount?: number
}): string {
  const verb = input.mode === 'hard_delete' ? 'PERMANENTLY DELETE' : 'ANONYMIZE'
  if (input.subjectCount > 0) {
    const noun = input.subjectCount === 1 ? 'SUBJECT' : 'SUBJECTS'
    return `${verb} ${input.subjectCount} ${noun}`
  }
  const count = Math.max(1, input.identifierCount ?? 1)
  const noun = count === 1 ? 'IDENTIFIER' : 'IDENTIFIERS'
  return `${verb} ${count} ${noun}`
}

export function buildCoverageUnknownBlockers(
  registry: Pick<SubjectPrivacyRegistry, 'notCovered'> & {
    coverageStatus?: SubjectPrivacyCoverageStatus
  },
): SubjectErasurePreviewBlocker[] {
  const blockers: SubjectErasurePreviewBlocker[] = []
  for (const entry of registry.notCovered) {
    const tables = (entry.tables ?? []).map((table) => table.trim()).filter(Boolean)
    const detailKey = `data_exit.erasure.coverageReasons.${entry.reason}`
    if (tables.length > 0) {
      for (const table of Array.from(new Set(tables)).sort((a, b) => a.localeCompare(b))) {
        blockers.push({
          classId: `${entry.moduleId}.coverage`,
          moduleId: entry.moduleId,
          table,
          count: 1,
          reason: 'coverage_unknown',
          canFallbackAnonymize: false,
          detailKey,
        })
      }
    } else {
      blockers.push({
        classId: `${entry.moduleId}.coverage`,
        moduleId: entry.moduleId,
        table: entry.moduleId,
        count: 1,
        reason: 'coverage_unknown',
        canFallbackAnonymize: false,
        detailKey,
      })
    }
  }

  if (blockers.length === 0 && registry.coverageStatus === 'incomplete') {
    blockers.push({
      classId: 'data_exit.coverage',
      moduleId: 'data_exit',
      table: 'data_exit',
      count: 1,
      reason: 'coverage_unknown',
      canFallbackAnonymize: false,
      detailKey: 'data_exit.erasure.coverageReasons.coverage_incomplete',
    })
  }

  return blockers.sort(
    (a, b) =>
      a.moduleId.localeCompare(b.moduleId) ||
      a.table.localeCompare(b.table) ||
      (a.detailKey ?? '').localeCompare(b.detailKey ?? ''),
  )
}

function canonicalNotCovered(notCovered: readonly NotCoveredModuleEntry[]) {
  return [...notCovered]
    .map((entry) => ({
      moduleId: entry.moduleId,
      reason: entry.reason,
      tables: [...(entry.tables ?? [])].sort((a, b) => a.localeCompare(b)),
    }))
    .sort((a, b) => a.moduleId.localeCompare(b.moduleId) || a.reason.localeCompare(b.reason))
}

export function computeCanonicalPlanDigest(input: {
  tenantId: string
  organizationId: string | null
  mode: PrivacyEraseMode
  hardDeletePolicy: PrivacyHardDeletePolicy
  subjectKeys: string[]
  classes: Array<{
    classId: string
    erasePhase: PrivacyErasePhase
    deleted: number
    anonymized: number
    retained: PrivacyRetainedEntry[]
    blockers: SubjectErasurePreviewBlocker[]
    filesToDelete: number
  }>
  notCovered: NotCoveredModuleEntry[]
  coverageStatus?: SubjectPrivacyCoverageStatus
  topLevelBlockers?: readonly SubjectErasurePreviewBlocker[]
}): string {
  const coverageStatus: SubjectPrivacyCoverageStatus =
    input.coverageStatus ?? (input.notCovered.length === 0 ? 'complete' : 'incomplete')
  return sha256Hex(
    canonicalJson({
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      mode: input.mode,
      hardDeletePolicy: input.hardDeletePolicy,
      subjectKeys: [...input.subjectKeys].sort((a, b) => a.localeCompare(b)),
      classes: [...input.classes]
        .map((entry) => ({
          classId: entry.classId,
          erasePhase: entry.erasePhase,
          deleted: entry.deleted,
          anonymized: entry.anonymized,
          retainedCount: entry.retained.reduce((acc, r) => acc + r.count, 0),
          filesToDelete: entry.filesToDelete,
          blockerReasons: entry.blockers.map((b) => `${b.reason}:${b.table}:${b.count}`).sort((a, b) => a.localeCompare(b)),
        }))
        .sort((a, b) => a.classId.localeCompare(b.classId)),
      coverageStatus,
      notCovered: canonicalNotCovered(input.notCovered),
      ...(input.topLevelBlockers?.length
        ? {
            topLevelBlockers: input.topLevelBlockers
              .map((b) => `${b.moduleId}:${b.classId}:${b.reason}:${b.table}:${b.count}:${b.detailKey ?? ''}`)
              .sort((a, b) => a.localeCompare(b)),
          }
        : {}),
    }),
  )
}

export function createPlanHashToken(
  payload: Omit<PlanHashPayload, 'v'>,
  secret?: string,
): string {
  const full: PlanHashPayload = { v: 1, ...payload }
  const encoded = Buffer.from(canonicalJson(full), 'utf8').toString('base64url')
  const sig = crypto
    .createHmac('sha256', resolveSigningKey(secret))
    .update(encoded)
    .digest('base64url')
  return `v1.${encoded}.${sig}`
}

export function decodePlanHashToken(token: string, secret?: string): PlanHashPayload | null {
  if (typeof token !== 'string' || !token.startsWith('v1.')) return null
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const [, encoded, providedSig] = parts
  if (!encoded || !providedSig) return null
  const expectedSig = crypto
    .createHmac('sha256', resolveSigningKey(secret))
    .update(encoded)
    .digest('base64url')
  const providedSignature = Buffer.from(providedSig, 'utf8')
  const expectedSignature = Buffer.from(expectedSig, 'utf8')
  if (
    providedSignature.length !== expectedSignature.length ||
    !crypto.timingSafeEqual(providedSignature, expectedSignature)
  ) return null
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as PlanHashPayload
    if (!parsed || parsed.v !== 1 || typeof parsed.digest !== 'string' || typeof parsed.exp !== 'number') {
      return null
    }
    return parsed
  } catch {
    return null
  }
}

export function extractPlanDigest(token: string, secret?: string): string | null {
  const decoded = decodePlanHashToken(token, secret)
  return decoded?.digest ?? null
}

export function verifyPlanHashToken(
  token: string,
  expected: {
    purpose: PlanHashPurpose
    tenantId: string
    organizationId: string | null
    actorUserId: string
    mode: PrivacyEraseMode
    hardDeletePolicy: PrivacyHardDeletePolicy
    digest?: string
    runId?: string
    subjectKeys?: string[]
    ignoreExpiry?: boolean
  },
  opts: { now?: Date; secret?: string } = {},
): PlanHashVerifyResult {
  const payload = decodePlanHashToken(token, opts.secret)
  if (!payload) return { ok: false, reason: 'invalid' }

  const nowMs = (opts.now ?? new Date()).getTime()
  if (!expected.ignoreExpiry && payload.exp <= nowMs) {
    return { ok: false, reason: 'expired' }
  }

  if (
    payload.purpose !== expected.purpose ||
    payload.tenantId !== expected.tenantId ||
    payload.organizationId !== expected.organizationId ||
    payload.actorUserId !== expected.actorUserId ||
    payload.mode !== expected.mode ||
    payload.hardDeletePolicy !== expected.hardDeletePolicy
  ) {
    return { ok: false, reason: 'mismatch' }
  }

  if (expected.runId !== undefined && payload.runId !== expected.runId) {
    return { ok: false, reason: 'mismatch' }
  }

  if (expected.digest !== undefined && payload.digest !== expected.digest) {
    return { ok: false, reason: 'mismatch' }
  }

  if (expected.subjectKeys !== undefined) {
    const sortedExpected = [...expected.subjectKeys].sort((a, b) => a.localeCompare(b))
    const sortedActual = [...payload.subjectKeys].sort((a, b) => a.localeCompare(b))
    if (canonicalJson(sortedExpected) !== canonicalJson(sortedActual)) {
      return { ok: false, reason: 'mismatch' }
    }
  }

  return { ok: true, payload }
}

function buildLookupFromIdentifiers(identifiers: PrivacyIdentifier[]): PrivacyLookup {
  const emails = identifiers.filter((entry) => entry.kind === 'email').map((entry) => entry.value)
  const phones = identifiers.filter((entry) => entry.kind === 'phone').map((entry) => entry.value)
  return {
    ...(emails.length > 0 ? { emails } : {}),
    ...(phones.length > 0 ? { phones } : {}),
    ...(identifiers.length > 0 ? { identifiers } : {}),
  }
}

export function normalizeErasureRefs(
  refs: readonly PrivacyRecordRef[] | undefined,
  fallbackOrgId: string | null,
): PrivacyErasureRecordRef[] {
  if (!refs || refs.length === 0) return []
  return refs.map((ref) => ({
    entityType: ref.entityType,
    recordId: ref.recordId,
    organizationId: ref.organizationId !== undefined ? ref.organizationId : fallbackOrgId,
  }))
}

function dedupeRefs(refs: PrivacyErasureRecordRef[]): PrivacyErasureRecordRef[] {
  const map = new Map<string, PrivacyErasureRecordRef>()
  for (const ref of refs) {
    const key = `${ref.entityType}\0${ref.recordId}\0${ref.organizationId ?? ''}`
    if (!map.has(key)) map.set(key, ref)
  }
  return Array.from(map.values())
}

function mergeTableBreakdown(
  target: Map<string, PrivacyEraseTableBreakdown>,
  entries: PrivacyEraseTableBreakdown[] | undefined,
): void {
  if (!entries) return
  for (const entry of entries) {
    const key = `${entry.table}\0${entry.action}\0${entry.reason ?? ''}`
    const existing = target.get(key)
    if (!existing) {
      target.set(key, { ...entry })
    } else {
      existing.count += entry.count
    }
  }
}

function normalizeTargetIdentifiers(
  registry: SubjectPrivacyRegistry,
  rawIdentifiers: PrivacyIdentifier[] | undefined,
): PrivacyIdentifier[] {
  if (!rawIdentifiers || rawIdentifiers.length === 0) return []
  const availableKindSet = new Set(registry.identifierKinds.map((entry) => entry.kind))
  for (const raw of rawIdentifiers) {
    if (!availableKindSet.has(raw.kind)) {
      throw new DataExitError('unknown_identifier_kind', `Unknown identifier kind "${raw.kind}"`)
    }
  }
  return rawIdentifiers
    .map((entry) => normalizePrivacyIdentifier(entry, registry.normalizeModes))
    .filter((entry) => entry.value.length > 0)
}

export async function previewSubjectErasure(
  deps: SubjectErasurePlannerDeps,
  input: {
    scope: PrivacyScope
    actorUserId: string
    mode: PrivacyEraseMode
    hardDeletePolicy?: PrivacyHardDeletePolicy
    target: ErasureTargetInput
    purpose?: 'submit' | 'approve'
    runId?: string
    ttlMs?: number
  },
): Promise<SubjectErasurePreviewResult> {
  const now = (deps.now ?? (() => new Date()))()
  const hardDeletePolicy: PrivacyHardDeletePolicy = input.hardDeletePolicy ?? 'strict'
  const fallbackOrgId = input.scope.organizationId ?? null
  const subjects = input.target.subjects ?? []
  assertKnownSubjectKinds(deps.registry, subjects)
  const verifiedIdentifiers = normalizeTargetIdentifiers(deps.registry, input.target.verifiedIdentifiers)
  const lookup = buildLookupFromIdentifiers(verifiedIdentifiers)
  const requestedIdKinds = new Set(verifiedIdentifiers.map((entry) => entry.kind))

  const ordered = getOrderedErasureClasses(deps.registry)
  const getAnyHandler = (dc: RegisteredPrivacyClass): PrivacyOperationHandler | null =>
    deps.resolveHandler ? deps.resolveHandler(dc) : resolveAnyPrivacyHandler(deps.container, dc)
  const getEraseHandler = (dc: RegisteredPrivacyClass) => {
    if (deps.resolveHandler) {
      const handler = deps.resolveHandler(dc)
      if (!handler || typeof handler.eraseSubject !== 'function') return null
      if (dc.capabilities && !dc.capabilities.includes('erase')) return null
      return handler as PrivacyErasureHandler
    }
    return resolveErasureHandler(deps.container, dc)
  }
  const getPostHandler = (dc: RegisteredPrivacyClass) => {
    if (deps.resolveHandler) {
      const handler = deps.resolveHandler(dc)
      if (!handler || typeof handler.postErase !== 'function') return null
      if (dc.capabilities && !dc.capabilities.includes('post_erase')) return null
      return handler as PrivacyPostEraseHandler
    }
    return resolvePostEraseHandler(deps.container, dc)
  }

  const classResults: SubjectErasurePreviewClass[] = []
  const allTouchedRefs: PrivacyErasureRecordRef[] = []
  const allAttachmentOwnerRefs: PrivacyErasureRecordRef[] = []
  const allDeletedRefs: PrivacyErasureRecordRef[] = []
  const allAnonymizedRefs: PrivacyErasureRecordRef[] = []
  const allFilesToDelete = new Set<string>()
  const subjectsRequiringSurvivingRoot = new Set<string>()

  const evaluateDomainClass = async (
    dataClass: RegisteredPrivacyClass,
    phase: 'dependant' | 'root',
  ): Promise<SubjectErasurePreviewClass | null> => {
    const matchingSubjects = subjects.filter((s) => dataClass.subjectKinds.includes(s.kind))
    const matchesByIdentifier =
      subjects.length === 0 &&
      verifiedIdentifiers.length > 0 &&
      (dataClass.identifierKinds ?? []).some((kind) => requestedIdKinds.has(kind))
    const forceEvaluate =
      dataClass.alwaysEvaluateOnErasure === true &&
      (subjects.length > 0 || verifiedIdentifiers.length > 0)

    if (matchingSubjects.length === 0 && !matchesByIdentifier && !forceEvaluate) {
      return null
    }

    const supportedModes = getSupportedEraseModes(dataClass)
    const eraseHandler = getEraseHandler(dataClass)
    const anyHandler = getAnyHandler(dataClass)

    const requests: Array<{ subject?: PrivacySubject }> =
      matchingSubjects.length > 0
        ? matchingSubjects.map((subject) => ({ subject }))
        : [{ subject: undefined }]

    let deleted = 0
    let anonymized = 0
    const retained: PrivacyRetainedEntry[] = []
    const blockers: SubjectErasurePreviewBlocker[] = []
    const breakdownMap = new Map<string, PrivacyEraseTableBreakdown>()
    let filesCount = 0

    if (!eraseHandler) {
      let totalCount = 0
      let countFailed = false
      if (anyHandler && typeof anyHandler.countSubject === 'function') {
        for (const req of requests) {
          try {
            const counted = await anyHandler.countSubject({
              scope: input.scope,
              subject: req.subject,
              lookup,
            })
            totalCount += counted.sections.reduce((acc, s) => acc + s.records, 0) + (counted.files ?? 0)
          } catch (error) {
            countFailed = true
            logger.warn('Failed to count records for export-only privacy class during erasure preview', {
              err: error,
              classId: dataClass.id,
            })
            getTelemetryRuntime()?.reportError(error, {
              module: 'data_exit',
              code: 'data_exit.erasure_preview_count_failed',
              attributes: { classId: dataClass.id },
            })
          }
        }
      } else {
        countFailed = true
      }

      if (totalCount > 0 || countFailed) {
        blockers.push({
          table: dataClass.tables[0] ?? dataClass.id,
          reason: 'handler_unsupported',
          classId: dataClass.id,
          moduleId: dataClass.moduleId,
          count: Math.max(1, totalCount),
          canFallbackAnonymize: false,
        })
      }

      return {
        classId: dataClass.id,
        moduleId: dataClass.moduleId,
        erasePhase: phase,
        tables: [...dataClass.tables],
        supportedModes,
        deleted: 0,
        anonymized: 0,
        retained: [],
        filesToDelete: 0,
        blockers,
        tableBreakdown: [],
        status: blockers.length > 0 ? 'unsupported' : 'zero_match',
      }
    }

    for (const req of requests) {
      const subjectKey = req.subject ? `${req.subject.kind}\0${req.subject.id}` : null
      let effectiveMode: PrivacyEraseMode = input.mode

      if (
        phase === 'root' &&
        input.mode === 'hard_delete' &&
        hardDeletePolicy === 'fallback_anonymize' &&
        subjectKey &&
        subjectsRequiringSurvivingRoot.has(subjectKey)
      ) {
        effectiveMode = 'anonymize'
      }

      if (!supportedModes.includes(effectiveMode)) {
        if (
          effectiveMode === 'hard_delete' &&
          hardDeletePolicy === 'fallback_anonymize' &&
          supportedModes.includes('anonymize')
        ) {
          effectiveMode = 'anonymize'
        } else {
          let affectedCount = 0
          let countFailed = false
          if (anyHandler && typeof anyHandler.countSubject === 'function') {
            try {
              const counted = await anyHandler.countSubject({
                scope: input.scope,
                subject: req.subject,
                lookup,
              })
              affectedCount = counted.sections.reduce((acc, s) => acc + s.records, 0) + (counted.files ?? 0)
            } catch (error) {
              countFailed = true
              getTelemetryRuntime()?.reportError(error, {
                module: 'data_exit',
                code: 'data_exit.erasure_preview_count_failed',
                attributes: { classId: dataClass.id },
              })
            }
          } else {
            countFailed = true
          }
          if (affectedCount > 0 || countFailed) {
            blockers.push({
              table: dataClass.tables[0] ?? dataClass.id,
              reason: 'handler_unsupported',
              classId: dataClass.id,
              moduleId: dataClass.moduleId,
              count: Math.max(1, affectedCount),
              canFallbackAnonymize: supportedModes.includes('anonymize'),
              ...(req.subject ? { subject: req.subject } : {}),
            })
          }
          continue
        }
      }

      const result = await eraseHandler.eraseSubject(
        {
          scope: input.scope,
          subject: req.subject,
          lookup,
        },
        {
          dryRun: true,
          mode: effectiveMode,
          fallbackToAnonymize: hardDeletePolicy === 'fallback_anonymize',
          classId: dataClass.id,
        },
      )

      deleted += result.deleted
      anonymized += result.anonymized
      if (result.retained?.length) {
        for (const entry of result.retained) {
          retained.push(entry)
          const requiredRoot = entry.requiresRootRef
          if (phase === 'dependant' && requiredRoot) {
            subjectsRequiringSurvivingRoot.add(`${requiredRoot.kind}\0${requiredRoot.id}`)
            if (
              input.mode === 'hard_delete' &&
              hardDeletePolicy === 'strict' &&
              !(result.blockers ?? []).some(
                (b) =>
                  b.subject?.kind === requiredRoot.kind && b.subject?.id === requiredRoot.id,
              )
            ) {
              blockers.push({
                table: entry.table,
                reason: 'referential_integrity',
                classId: dataClass.id,
                moduleId: dataClass.moduleId,
                count: Math.max(1, entry.count),
                canFallbackAnonymize: true,
                subject: requiredRoot,
                requiresRootRef: requiredRoot,
                ...(entry.retainedUntil ? { retainedUntil: entry.retainedUntil } : {}),
              })
            }
          }
        }
      }
      if (result.blockers?.length) {
        for (const blocker of result.blockers) {
          if (phase === 'dependant' && blocker.requiresRootRef) {
            subjectsRequiringSurvivingRoot.add(
              `${blocker.requiresRootRef.kind}\0${blocker.requiresRootRef.id}`,
            )
          }
          blockers.push({
            ...blocker,
            classId: dataClass.id,
            moduleId: dataClass.moduleId,
          })
        }
      }
      mergeTableBreakdown(breakdownMap, result.tableBreakdown)
      allTouchedRefs.push(...normalizeErasureRefs(result.touched, fallbackOrgId))
      allDeletedRefs.push(...normalizeErasureRefs(result.deletedRefs, fallbackOrgId))
      allAnonymizedRefs.push(...normalizeErasureRefs(result.anonymizedRefs, fallbackOrgId))
      allAttachmentOwnerRefs.push(...normalizeErasureRefs(result.attachmentOwnerRefs, fallbackOrgId))
      if (result.filesToDelete?.length) {
        filesCount += result.filesToDelete.length
        for (const fileId of result.filesToDelete) allFilesToDelete.add(fileId)
      }
    }

    const totalTouched = deleted + anonymized + retained.reduce((acc, r) => acc + r.count, 0) + filesCount
    const status: SubjectErasurePreviewClassStatus =
      blockers.length > 0 ? 'blocked' : totalTouched === 0 ? 'zero_match' : 'ready'

    return {
      classId: dataClass.id,
      moduleId: dataClass.moduleId,
      erasePhase: phase,
      tables: [...dataClass.tables],
      supportedModes,
      deleted,
      anonymized,
      retained,
      filesToDelete: filesCount,
      blockers,
      tableBreakdown: Array.from(breakdownMap.values()),
      status,
    }
  }

  // Stage 1: dependant drivers
  for (const dataClass of ordered.dependants) {
    const entry = await evaluateDomainClass(dataClass, 'dependant')
    if (entry) classResults.push(entry)
  }

  // Stage 2: root drivers
  for (const dataClass of ordered.roots) {
    const entry = await evaluateDomainClass(dataClass, 'root')
    if (entry) classResults.push(entry)
  }

  // Stage 3: post_erase drivers
  const dedupedTouched = dedupeRefs(allTouchedRefs)
  const dedupedDeleted = dedupeRefs(allDeletedRefs)
  const dedupedAnonymized = dedupeRefs(allAnonymizedRefs)
  const dedupedAttachmentOwners = dedupeRefs(allAttachmentOwnerRefs)
  const dedupedFiles = Array.from(allFilesToDelete).sort((a, b) => a.localeCompare(b))

  const canonicalSubjectKinds = getCanonicalSubjectKinds(deps.registry)
  const canonicalPostSubjects = subjects.filter((subject) => canonicalSubjectKinds.has(subject.kind))

  const postContext: PrivacyPostEraseContext = {
    scope: input.scope,
    mode: input.mode,
    subjects: canonicalPostSubjects,
    touchedRefs: dedupedTouched,
    deletedRefs: dedupedDeleted,
    anonymizedRefs: dedupedAnonymized,
    attachmentOwnerRefs: dedupedAttachmentOwners,
    filesToDelete: dedupedFiles,
  }

  for (const dataClass of ordered.postErase) {
    const postHandler = getPostHandler(dataClass)
    const supportedModes = getSupportedEraseModes(dataClass)
    if (!postHandler) {
      const hasWork = dedupedTouched.length > 0 || dedupedFiles.length > 0
      const blockers: SubjectErasurePreviewBlocker[] = hasWork
        ? [
            {
              table: dataClass.tables[0] ?? dataClass.id,
              reason: 'handler_unsupported',
              classId: dataClass.id,
              moduleId: dataClass.moduleId,
              count: Math.max(1, dedupedTouched.length + dedupedFiles.length),
              canFallbackAnonymize: false,
            },
          ]
        : []
      classResults.push({
        classId: dataClass.id,
        moduleId: dataClass.moduleId,
        erasePhase: getEffectiveErasePhase(dataClass),
        tables: [...dataClass.tables],
        supportedModes,
        deleted: 0,
        anonymized: 0,
        retained: [],
        filesToDelete: 0,
        blockers,
        tableBreakdown: [],
        status: blockers.length > 0 ? 'unsupported' : 'zero_match',
      })
      continue
    }

    const classPostContext: PrivacyPostEraseContext = {
      ...postContext,
      subjects:
        dataClass.subjectKinds.length > 0
          ? canonicalPostSubjects.filter((subject) => dataClass.subjectKinds.includes(subject.kind))
          : canonicalPostSubjects,
    }

    const result = await postHandler.postErase(classPostContext, {
      dryRun: true,
      mode: input.mode,
      fallbackToAnonymize: hardDeletePolicy === 'fallback_anonymize',
      classId: dataClass.id,
    })

    const blockers: SubjectErasurePreviewBlocker[] = (result.blockers ?? []).map((b) => ({
      ...b,
      classId: dataClass.id,
      moduleId: dataClass.moduleId,
    }))
    const retained = result.retained ?? []
    const totalAffected = result.deleted + result.anonymized + retained.reduce((acc, r) => acc + r.count, 0)

    classResults.push({
      classId: dataClass.id,
      moduleId: dataClass.moduleId,
      erasePhase: 'post_erase',
      tables: [...dataClass.tables],
      supportedModes,
      deleted: result.deleted,
      anonymized: result.anonymized,
      retained,
      filesToDelete: 0,
      blockers,
      tableBreakdown: result.tableBreakdown ?? [],
      status: blockers.length > 0 ? 'blocked' : totalAffected === 0 ? 'zero_match' : 'ready',
    })
  }

  const targetBlockers: SubjectErasurePreviewBlocker[] = []
  if (subjects.length === 0 && verifiedIdentifiers.length > 0) {
    const resolved = await resolveSubjects(
      { container: deps.container, registry: deps.registry, resolveHandler: getAnyHandler },
      { scope: input.scope, identifiers: verifiedIdentifiers, requireRootVerification: true },
    )
    if (resolved.scanIncomplete || resolved.subjects.length > 0) {
      targetBlockers.push({
        classId: 'data_exit.subject_target',
        moduleId: 'data_exit',
        table: 'data_exit_runs',
        count: Math.max(1, resolved.subjects.length),
        reason: resolved.scanIncomplete ? 'coverage_unknown' : 'subject_unresolved',
        canFallbackAnonymize: false,
      })
    }
  }

  const coverageBlockers = buildCoverageUnknownBlockers(deps.registry)
  const topLevelBlockers = [...coverageBlockers, ...targetBlockers]
  const allBlockers = [...topLevelBlockers, ...classResults.flatMap((entry) => entry.blockers)]
  const totals: SubjectErasurePreviewTotals = {
    deleted: classResults.reduce((acc, entry) => acc + entry.deleted, 0),
    anonymized: classResults.reduce((acc, entry) => acc + entry.anonymized, 0),
    retained: classResults.reduce(
      (acc, entry) => acc + entry.retained.reduce((rAcc, r) => rAcc + r.count, 0),
      0,
    ),
    blockers: allBlockers.length,
    filesToDelete: dedupedFiles.length,
  }

  const subjectKeys = buildCanonicalSubjectKeys({
    tenantId: input.scope.tenantId,
    subjects,
    verifiedIdentifiers,
    normalizeModes: deps.registry.normalizeModes,
  })

  const organizationId = input.scope.organizationId ?? null
  const planDigest = computeCanonicalPlanDigest({
    tenantId: input.scope.tenantId,
    organizationId,
    mode: input.mode,
    hardDeletePolicy,
    subjectKeys,
    classes: classResults,
    notCovered: deps.registry.notCovered,
    coverageStatus: deps.registry.coverageStatus,
    topLevelBlockers,
  })

  const exp = now.getTime() + (input.ttlMs ?? DATA_EXIT_ERASURE_PLAN_TTL_MS)
  const planHash = createPlanHashToken(
    {
      purpose: input.purpose ?? 'submit',
      digest: planDigest,
      tenantId: input.scope.tenantId,
      organizationId,
      actorUserId: input.actorUserId,
      ...(input.runId ? { runId: input.runId } : {}),
      mode: input.mode,
      hardDeletePolicy,
      subjectKeys,
      exp,
    },
    deps.secret,
  )

  const canApply =
    allBlockers.length === 0 &&
    deps.registry.coverageStatus !== 'incomplete' &&
    (subjects.length > 0 || verifiedIdentifiers.length > 0)
  const confirmationPhrase = buildErasureConfirmationPhrase({
    mode: input.mode,
    subjectCount: subjects.length,
    identifierCount: verifiedIdentifiers.length,
  })

  return {
    previewId: crypto.randomUUID(),
    planHash,
    planDigest,
    expiresAt: new Date(exp).toISOString(),
    mode: input.mode,
    hardDeletePolicy,
    canApply,
    classes: classResults,
    totals,
    blockers: allBlockers,
    notCovered: deps.registry.notCovered,
    subjectKeys,
    confirmationPhrase,
  }
}

export async function previewBatchSubjectErasure(
  deps: SubjectErasurePlannerDeps,
  input: {
    scope: PrivacyScope
    actorUserId: string
    mode: PrivacyEraseMode
    hardDeletePolicy?: PrivacyHardDeletePolicy
    subjects: PrivacySubject[]
    ttlMs?: number
  },
): Promise<BatchSubjectErasurePreviewResult> {
  const now = (deps.now ?? (() => new Date()))()
  const hardDeletePolicy: PrivacyHardDeletePolicy = input.hardDeletePolicy ?? 'strict'

  assertKnownSubjectKinds(deps.registry, input.subjects)
  const dedupedSubjects: PrivacySubject[] = []
  const seen = new Set<string>()
  for (const subject of input.subjects) {
    const key = subjectKeyOf(subject)
    if (seen.has(key)) continue
    seen.add(key)
    dedupedSubjects.push(subject)
  }

  const items: BatchSubjectErasurePreviewItem[] = []
  for (const subject of dedupedSubjects) {
    const preview = await previewSubjectErasure(deps, {
      scope: input.scope,
      actorUserId: input.actorUserId,
      mode: input.mode,
      hardDeletePolicy,
      target: { subjects: [subject] },
      purpose: 'submit',
      ttlMs: input.ttlMs,
    })
    items.push({
      subject,
      subjectKey: subjectKeyOf(subject),
      canApply: preview.canApply,
      planHash: preview.planHash,
      planDigest: preview.planDigest,
      totals: preview.totals,
      blockers: preview.blockers,
      classes: preview.classes,
    })
  }

  const eligibleCount = items.filter((item) => item.canApply).length
  const blockedCount = items.length - eligibleCount
  const subjectKeys = items.map((item) => item.subjectKey).sort((a, b) => a.localeCompare(b))
  const batchItems = items.map((item) => ({
    subjectKey: item.subjectKey,
    digest: item.planDigest,
    canApply: item.canApply,
  }))
  const organizationId = input.scope.organizationId ?? null
  const batchDigest = sha256Hex(
    canonicalJson({
      tenantId: input.scope.tenantId,
      organizationId,
      mode: input.mode,
      hardDeletePolicy,
      coverageStatus:
        deps.registry.coverageStatus ?? (deps.registry.notCovered.length === 0 ? 'complete' : 'incomplete'),
      notCovered: canonicalNotCovered(deps.registry.notCovered),
      batchItems,
    }),
  )
  const exp = now.getTime() + (input.ttlMs ?? DATA_EXIT_ERASURE_PLAN_TTL_MS)
  const planHash = createPlanHashToken(
    {
      purpose: 'batch',
      digest: batchDigest,
      tenantId: input.scope.tenantId,
      organizationId,
      actorUserId: input.actorUserId,
      mode: input.mode,
      hardDeletePolicy,
      subjectKeys,
      batchItems,
      exp,
    },
    deps.secret,
  )

  const confirmationPhrase = buildErasureConfirmationPhrase({
    mode: input.mode,
    subjectCount: eligibleCount > 0 ? eligibleCount : items.length,
  })

  return {
    previewId: crypto.randomUUID(),
    planHash,
    expiresAt: new Date(exp).toISOString(),
    mode: input.mode,
    hardDeletePolicy,
    confirmationPhrase,
    eligibleCount,
    blockedCount,
    notCovered: deps.registry.notCovered,
    items,
  }
}
