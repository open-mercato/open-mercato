import type { AwilixContainer } from 'awilix'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  normalizePrivacyIdentifier,
  type PrivacyHandler,
  type PrivacyIdentifier,
  type PrivacyLookup,
  type PrivacyScope,
  type PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import { buildMaskedSubjectLabel } from './subjectMasking'
import {
  getEffectiveErasePhase,
  resolvePrivacyHandler,
  type RegisteredPrivacyClass,
  type SubjectPrivacyRegistry,
} from './subjectRegistry'
import { DataExitError } from './tableJsonExporter'

const logger = createLogger('data_exit').child({ component: 'subject-resolver' })

export const DEFAULT_SUBJECT_RESOLVE_BUDGET_MS = 30_000

export type ResolvedSubjectCandidate = {
  kind: string
  id: string
  maskedLabel: string
  matchedBy: Array<{ kind: string; moduleId: string }>
  defaultSelected: boolean
}

export type ResolveSubjectsResult = {
  subjects: ResolvedSubjectCandidate[]
  unmatchedKinds: string[]
  scanIncomplete: boolean
  lookupFailures?: Array<{ classId: string; moduleId: string }>
}

export type ResolveSubjectsDeps = {
  container: AwilixContainer
  registry: SubjectPrivacyRegistry
  resolveHandler?: (dataClass: RegisteredPrivacyClass) => Partial<PrivacyHandler> | null
  now?: () => number
}

function buildLookupFromIdentifiers(identifiers: PrivacyIdentifier[]): PrivacyLookup {
  const emails = identifiers.filter((entry) => entry.kind === 'email').map((entry) => entry.value)
  const phones = identifiers.filter((entry) => entry.kind === 'phone').map((entry) => entry.value)
  return {
    ...(emails.length > 0 ? { emails } : {}),
    ...(phones.length > 0 ? { phones } : {}),
    identifiers,
  }
}

function extractMaskedLabelFromExport(
  subject: PrivacySubject,
  sections: Array<{ key: string; records: Array<Record<string, unknown>> }>,
): string {
  for (const section of sections) {
    const first = section.records[0]
    if (!first) continue
    const displayName =
      typeof first.displayName === 'string'
        ? first.displayName
        : typeof first.name === 'string'
          ? first.name
          : null
    const email =
      typeof first.primaryEmail === 'string'
        ? first.primaryEmail
        : typeof first.email === 'string'
          ? first.email
          : null
    const phone =
      typeof first.primaryPhone === 'string'
        ? first.primaryPhone
        : typeof first.phone === 'string'
          ? first.phone
          : null
    if (displayName || email || phone) {
      return buildMaskedSubjectLabel({ displayName, email, phone, fallbackId: subject.id })
    }
  }
  return buildMaskedSubjectLabel({ fallbackId: subject.id })
}

export async function resolveSubjects(
  deps: ResolveSubjectsDeps,
  input: {
    scope: PrivacyScope
    identifiers: PrivacyIdentifier[]
    budgetMs?: number
    requireRootVerification?: boolean
  },
): Promise<ResolveSubjectsResult> {
  const availableKindSet = new Set(deps.registry.identifierKinds.map((entry) => entry.kind))
  for (const raw of input.identifiers) {
    if (!availableKindSet.has(raw.kind)) {
      throw new DataExitError('unknown_identifier_kind', `Unknown identifier kind "${raw.kind}"`)
    }
  }

  const normalized = input.identifiers
    .map((entry) => normalizePrivacyIdentifier(entry, deps.registry.normalizeModes))
    .filter((entry) => entry.value.length > 0)

  const requestedKinds = Array.from(new Set(normalized.map((entry) => entry.kind)))
  const now = deps.now ?? (() => Date.now())
  const deadlineMs = now() + (input.budgetMs ?? DEFAULT_SUBJECT_RESOLVE_BUDGET_MS)
  const getHandler = deps.resolveHandler ?? ((dataClass) => resolvePrivacyHandler(deps.container, dataClass))

  let scanIncomplete = false
  const markScanIncomplete = () => {
    scanIncomplete = true
  }

  const matchedKinds = new Set<string>()
  const failedLookupClasses = new Set<RegisteredPrivacyClass>()
  const candidateMap = new Map<
    string,
    {
      subject: PrivacySubject
      matchedBy: Array<{ kind: string; moduleId: string }>
    }
  >()

  for (const dataClass of deps.registry.classes) {
    const declaredKinds = new Set(dataClass.identifierKinds ?? [])
    const relevantIdentifiers = normalized.filter((entry) => declaredKinds.has(entry.kind))
    if (relevantIdentifiers.length === 0) continue

    const handler = getHandler(dataClass)
    if (!handler || typeof handler.findSubjects !== 'function') {
      if (input.requireRootVerification && getEffectiveErasePhase(dataClass) === 'root') {
        markScanIncomplete()
        failedLookupClasses.add(dataClass)
      }
      continue
    }

    for (const identifier of relevantIdentifiers) {
      try {
        const lookup = buildLookupFromIdentifiers([identifier])
        const hits = await handler.findSubjects(input.scope, lookup, {
          deadlineMs,
          markScanIncomplete,
        })
        if (hits.length > 0) matchedKinds.add(identifier.kind)
        for (const hit of hits) {
          const key = `${hit.kind}\0${hit.id}`
          const existing = candidateMap.get(key)
          if (!existing) {
            candidateMap.set(key, {
              subject: hit,
              matchedBy: [{ kind: identifier.kind, moduleId: dataClass.moduleId }],
            })
          } else if (
            !existing.matchedBy.some(
              (m) => m.kind === identifier.kind && m.moduleId === dataClass.moduleId,
            )
          ) {
            existing.matchedBy.push({ kind: identifier.kind, moduleId: dataClass.moduleId })
          }
        }
      } catch (error) {
        markScanIncomplete()
        failedLookupClasses.add(dataClass)
        logger.warn('Subject lookup failed for privacy class', {
          err: error,
          classId: dataClass.id,
          identifierKind: identifier.kind,
        })
        getTelemetryRuntime()?.reportError(error, {
          module: 'data_exit',
          code: 'data_exit.subject_resolve_class_failed',
          attributes: { classId: dataClass.id },
        })
      }
    }
  }

  const candidates = Array.from(candidateMap.values())
  const hasNonStaffMatch = candidates.some((entry) => entry.subject.kind !== 'auth:user')

  const ownerClassBySubjectKind = new Map<string, RegisteredPrivacyClass>()
  for (const dataClass of deps.registry.classes) {
    if (dataClass.subjectKinds.length === 1 && !ownerClassBySubjectKind.has(dataClass.subjectKinds[0])) {
      ownerClassBySubjectKind.set(dataClass.subjectKinds[0], dataClass)
    }
  }

  const subjects: ResolvedSubjectCandidate[] = []
  for (const entry of candidates) {
    let maskedLabel = buildMaskedSubjectLabel({ fallbackId: entry.subject.id })
    const ownerClass = ownerClassBySubjectKind.get(entry.subject.kind)
    const ownerHandler = ownerClass ? getHandler(ownerClass) : null
    if (!input.requireRootVerification && ownerHandler && typeof ownerHandler.exportSubject === 'function') {
      try {
        const exported = await ownerHandler.exportSubject({
          scope: input.scope,
          subject: entry.subject,
          lookup: {},
        })
        maskedLabel = extractMaskedLabelFromExport(entry.subject, exported.sections)
      } catch (error) {
        logger.warn('Failed to build masked label for subject candidate', {
          err: error,
          subjectKind: entry.subject.kind,
        })
        try {
          getTelemetryRuntime()?.reportError(error, {
            module: 'data_exit',
            code: 'data_exit.subject_mask_label_failed',
          })
        } catch {
          // Non-fatal telemetry failure
        }
      }
    }

    const defaultSelected = !(hasNonStaffMatch && entry.subject.kind === 'auth:user')
    subjects.push({
      kind: entry.subject.kind,
      id: entry.subject.id,
      maskedLabel,
      matchedBy: entry.matchedBy,
      defaultSelected,
    })
  }

  subjects.sort(
    (a, b) =>
      Number(b.defaultSelected) - Number(a.defaultSelected) ||
      a.kind.localeCompare(b.kind) ||
      a.id.localeCompare(b.id),
  )

  const unmatchedKinds = requestedKinds.filter((kind) => !matchedKinds.has(kind))

  return {
    subjects,
    unmatchedKinds,
    scanIncomplete,
    ...(failedLookupClasses.size > 0
      ? { lookupFailures: Array.from(failedLookupClasses, ({ id, moduleId }) => ({ classId: id, moduleId })) }
      : {}),
  }
}
