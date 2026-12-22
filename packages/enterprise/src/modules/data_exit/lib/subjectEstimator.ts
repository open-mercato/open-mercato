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
import {
  getCanonicalSubjectKinds,
  resolvePrivacyHandler,
  type NotCoveredModuleEntry,
  type RegisteredPrivacyClass,
  type SubjectPrivacyRegistry,
} from './subjectRegistry'

const logger = createLogger('data_exit').child({ component: 'subject-estimator' })

export const SUBJECT_ESTIMATE_FULL_READ_CAP = 10_000

export type SubjectEstimateClassRow = {
  classId: string
  moduleId: string
  sections: Array<{ key: string; records: number }>
  records: number
  files: number
  bytes: number | null
  method: 'count' | 'full_read'
  capped: boolean
  status: 'ok' | 'failed'
}

export type SubjectEstimateResult = {
  classes: SubjectEstimateClassRow[]
  totals: {
    records: number
    files: number
    bytes: number
  }
  notCovered: NotCoveredModuleEntry[]
}

export type EstimateSubjectsDeps = {
  container: AwilixContainer
  registry: SubjectPrivacyRegistry
  resolveHandler?: (dataClass: RegisteredPrivacyClass) => PrivacyHandler | null
  fullReadCap?: number
}

function buildLookup(
  identifiers: PrivacyIdentifier[] | undefined,
  registry: SubjectPrivacyRegistry,
): PrivacyLookup {
  if (!identifiers || identifiers.length === 0) return {}
  const normalized = identifiers
    .map((entry) => normalizePrivacyIdentifier(entry, registry.normalizeModes))
    .filter((entry) => entry.value.length > 0)
  const emails = normalized.filter((entry) => entry.kind === 'email').map((entry) => entry.value)
  const phones = normalized.filter((entry) => entry.kind === 'phone').map((entry) => entry.value)
  return {
    ...(emails.length > 0 ? { emails } : {}),
    ...(phones.length > 0 ? { phones } : {}),
    ...(normalized.length > 0 ? { identifiers: normalized } : {}),
  }
}

export async function estimateSubjects(
  deps: EstimateSubjectsDeps,
  input: {
    scope: PrivacyScope
    subjects: PrivacySubject[]
    identifiers?: PrivacyIdentifier[]
  },
): Promise<SubjectEstimateResult> {
  const getHandler = deps.resolveHandler ?? ((dataClass) => resolvePrivacyHandler(deps.container, dataClass))
  const fullReadCap = deps.fullReadCap ?? SUBJECT_ESTIMATE_FULL_READ_CAP
  const lookup = buildLookup(input.identifiers, deps.registry)

  const canonicalSubjectKinds = getCanonicalSubjectKinds(deps.registry)
  const knownSubjects = input.subjects.filter((subject) => canonicalSubjectKinds.has(subject.kind))
  const classRows: SubjectEstimateClassRow[] = []

  for (const dataClass of deps.registry.classes) {
    if (dataClass.capabilities && !dataClass.capabilities.includes('export')) continue
    const matchingSubjects =
      dataClass.subjectKinds.length === 0
        ? knownSubjects
        : knownSubjects.filter((subject) => dataClass.subjectKinds.includes(subject.kind))

    if (matchingSubjects.length === 0) continue

    const handler = getHandler(dataClass)
    if (!handler) continue

    const sectionCounts = new Map<string, number>()
    let files = 0
    let bytesKnown = false
    let bytesTotal = 0
    let method: 'count' | 'full_read' = typeof handler.countSubject === 'function' ? 'count' : 'full_read'
    let capped = false
    let status: 'ok' | 'failed' = 'ok'

    try {
      for (const subject of matchingSubjects) {
        if (typeof handler.countSubject === 'function') {
          method = 'count'
          const count = await handler.countSubject({
            scope: input.scope,
            subject,
            lookup,
          })
          for (const section of count.sections) {
            sectionCounts.set(section.key, (sectionCounts.get(section.key) ?? 0) + section.records)
          }
          files += Math.max(0, count.files ?? 0)
          if (typeof count.bytes === 'number') {
            bytesKnown = true
            bytesTotal += Math.max(0, count.bytes)
          }
        } else if (typeof handler.exportSubject === 'function') {
          method = 'full_read'
          const exported = await handler.exportSubject({
            scope: input.scope,
            subject,
            lookup,
          })
          let runningTotal = Array.from(sectionCounts.values()).reduce((sum, n) => sum + n, 0)
          for (const section of exported.sections) {
            const remaining = Math.max(0, fullReadCap - runningTotal)
            if (section.records.length > remaining) {
              sectionCounts.set(section.key, (sectionCounts.get(section.key) ?? 0) + remaining)
              runningTotal = fullReadCap
              capped = true
              break
            }
            sectionCounts.set(section.key, (sectionCounts.get(section.key) ?? 0) + section.records.length)
            runningTotal += section.records.length
          }
          files += exported.files?.length ?? 0
        }
      }
    } catch (error) {
      status = 'failed'
      logger.warn('Subject estimate failed for privacy class', {
        err: error,
        classId: dataClass.id,
      })
      getTelemetryRuntime()?.reportError(error, {
        module: 'data_exit',
        code: 'data_exit.subject_estimate_class_failed',
        attributes: { classId: dataClass.id },
      })
    }

    const sections = Array.from(sectionCounts.entries()).map(([key, records]) => ({ key, records }))
    const records = sections.reduce((sum, entry) => sum + entry.records, 0)

    if (status === 'ok' && records === 0 && files === 0) continue

    classRows.push({
      classId: dataClass.id,
      moduleId: dataClass.moduleId,
      sections,
      records,
      files,
      bytes: bytesKnown ? bytesTotal : null,
      method,
      capped,
      status,
    })
  }

  const totals = {
    records: classRows.reduce((sum, row) => sum + row.records, 0),
    files: classRows.reduce((sum, row) => sum + row.files, 0),
    bytes: classRows.reduce((sum, row) => sum + (row.bytes ?? 0), 0),
  }

  return {
    classes: classRows,
    totals,
    notCovered: deps.registry.notCovered,
  }
}
