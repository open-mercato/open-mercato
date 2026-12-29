import type {
  AccessScopeFieldHook,
  AccessScopeQueryHook,
  AccessSubject,
  FieldAccessLevel,
  FieldUse,
  RowAccessDecision,
} from '../types'
import { AccessFieldQueryDeniedError } from '../errors'

export const RECORD_ACCESS_FIXTURE_MASK = '••••'

export type RecordAccessFixtureDecision =
  | RowAccessDecision
  | ((subject: AccessSubject) => RowAccessDecision | Promise<RowAccessDecision>)

export type RecordAccessFixtureConfig = {
  decisions?: Record<string, RecordAccessFixtureDecision>
  fieldLevels?: Record<string, Record<string, FieldAccessLevel>>
  excludedIndexFields?: Record<string, string[]>
  maskValue?: unknown
}

export type RecordAccessFixtureCall = { entityId: string; subject: AccessSubject }

export type RecordAccessFixture = {
  queryHook: AccessScopeQueryHook
  fieldHook: AccessScopeFieldHook
  decideCalls: RecordAccessFixtureCall[]
  validateCalls: Array<RecordAccessFixtureCall & { use: FieldUse }>
  projectCalls: RecordAccessFixtureCall[]
  setDecision(entityId: string, decision: RecordAccessFixtureDecision): void
  setFieldLevels(entityId: string, levels: Record<string, FieldAccessLevel>): void
  reset(): void
}

export function createRecordAccessFixture(config: RecordAccessFixtureConfig = {}): RecordAccessFixture {
  const decisions = new Map<string, RecordAccessFixtureDecision>(Object.entries(config.decisions ?? {}))
  const fieldLevels = new Map<string, Record<string, FieldAccessLevel>>(Object.entries(config.fieldLevels ?? {}))
  const excludedIndexFields = new Map<string, string[]>(Object.entries(config.excludedIndexFields ?? {}))
  const maskValue = config.maskValue ?? RECORD_ACCESS_FIXTURE_MASK
  const decideCalls: RecordAccessFixtureCall[] = []
  const validateCalls: Array<RecordAccessFixtureCall & { use: FieldUse }> = []
  const projectCalls: RecordAccessFixtureCall[] = []

  const queryHook: AccessScopeQueryHook = {
    governs(entityId) {
      return decisions.has(entityId) || fieldLevels.has(entityId)
    },
    async decide(entityId, subject) {
      decideCalls.push({ entityId, subject })
      const configured = decisions.get(entityId)
      if (!configured) return { kind: 'unrestricted' }
      return typeof configured === 'function' ? configured(subject) : configured
    },
    async excludedIndexFields(entityId) {
      return [...(excludedIndexFields.get(entityId) ?? [])]
    },
  }

  const fieldHook: AccessScopeFieldHook = {
    governs(entityId) {
      return fieldLevels.has(entityId)
    },
    async validateQuery(entityId, subject, use) {
      validateCalls.push({ entityId, subject, use })
      const levels = fieldLevels.get(entityId)
      if (!levels) return
      const queried = [...use.filter, ...use.sort, ...use.group, ...use.aggregate, ...use.search]
      const denied = Array.from(new Set(queried.filter((field) => {
        const level = levels[field]
        return level === 'hidden' || level === 'masked'
      })))
      if (denied.length > 0) throw new AccessFieldQueryDeniedError(entityId, denied)
    },
    async projectRows(entityId, subject, rows) {
      projectCalls.push({ entityId, subject })
      const levels = fieldLevels.get(entityId)
      if (!levels) return rows
      return rows.map((row) => {
        const projected: Record<string, unknown> = { ...row }
        for (const [field, level] of Object.entries(levels)) {
          if (level === 'hidden') delete projected[field]
          else if (level === 'masked' && field in projected) projected[field] = maskValue
        }
        return projected as typeof row
      })
    },
    maskValue(entityId, field) {
      return fieldLevels.get(entityId)?.[field] === 'masked' ? maskValue : undefined
    },
  }

  return {
    queryHook,
    fieldHook,
    decideCalls,
    validateCalls,
    projectCalls,
    setDecision(entityId, decision) {
      decisions.set(entityId, decision)
    },
    setFieldLevels(entityId, levels) {
      fieldLevels.set(entityId, levels)
    },
    reset() {
      decideCalls.length = 0
      validateCalls.length = 0
      projectCalls.length = 0
    },
  }
}
