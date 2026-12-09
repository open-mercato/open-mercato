import { z } from 'zod'

const SNAKE_SEGMENT = /^[a-z][a-z0-9_]*$/
const CLASS_ID = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/
const SUBJECT_KIND = /^[a-z][a-z0-9_]*:[a-z][a-z0-9_]*$/
const MODULE_IDENTIFIER_KIND = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/
const TABLE_NAME = /^[a-z][a-z0-9_]*$/

export const PRIVACY_IDENTIFIER_NORMALIZE_MODES = ['email', 'phone_e164', 'trim', 'upper_alnum'] as const
export type PrivacyIdentifierNormalizeMode = (typeof PRIVACY_IDENTIFIER_NORMALIZE_MODES)[number]

export type PrivacyIdentifierKindDeclaration = {
  kind: string
  labelKey: string
  normalize?: PrivacyIdentifierNormalizeMode
  subjectKind?: string
}

export const PLATFORM_PRIVACY_IDENTIFIER_KINDS: readonly PrivacyIdentifierKindDeclaration[] = [
  { kind: 'email', labelKey: 'data_exit.subject.identifierKinds.email', normalize: 'email' },
  { kind: 'phone', labelKey: 'data_exit.subject.identifierKinds.phone', normalize: 'phone_e164' },
  { kind: 'national_id', labelKey: 'data_exit.subject.identifierKinds.national_id', normalize: 'upper_alnum' },
  { kind: 'tax_id', labelKey: 'data_exit.subject.identifierKinds.tax_id', normalize: 'upper_alnum' },
  { kind: 'user_id', labelKey: 'data_exit.subject.identifierKinds.user_id', normalize: 'trim', subjectKind: 'auth:user' },
  { kind: 'person_id', labelKey: 'data_exit.subject.identifierKinds.person_id', normalize: 'trim', subjectKind: 'customers:person' },
  { kind: 'portal_user_id', labelKey: 'data_exit.subject.identifierKinds.portal_user_id', normalize: 'trim', subjectKind: 'customer_accounts:user' },
  { kind: 'team_member_id', labelKey: 'data_exit.subject.identifierKinds.team_member_id', normalize: 'trim', subjectKind: 'staff:team_member' },
] as const

export const PLATFORM_PRIVACY_IDENTIFIER_KIND_SET: ReadonlySet<string> = new Set(
  PLATFORM_PRIVACY_IDENTIFIER_KINDS.map((entry) => entry.kind),
)

const PLATFORM_NORMALIZE_MAP = new Map<string, PrivacyIdentifierNormalizeMode>(
  PLATFORM_PRIVACY_IDENTIFIER_KINDS
    .filter((entry): entry is PrivacyIdentifierKindDeclaration & { normalize: PrivacyIdentifierNormalizeMode } => Boolean(entry.normalize))
    .map((entry) => [entry.kind, entry.normalize]),
)

export type PrivacyScope = {
  tenantId: string
  organizationId?: string
}

export type PrivacySubject = {
  kind: string
  id: string
}

export type PrivacyIdentifier = {
  kind: string
  value: string
}

export type PrivacyLookup = {
  emails?: string[]
  phones?: string[]
  identifiers?: PrivacyIdentifier[]
}

export type PrivacyRequest = {
  scope: PrivacyScope
  subject?: PrivacySubject
  lookup: PrivacyLookup
}

export type PrivacyRecordRef = {
  entityType: string
  recordId: string
  organizationId?: string | null
}

export type PrivacyRetainReason = 'legal_retention' | 'open_case' | 'other_party'

export type PrivacyExportSection = {
  key: string
  records: Array<Record<string, unknown>>
}

export type PrivacyExportFileRef = {
  attachmentId: string
  fileName: string
}

export type PrivacyExportResult = {
  sections: PrivacyExportSection[]
  files?: PrivacyExportFileRef[]
  related?: PrivacySubject[]
}

export type PrivacyCountSection = {
  key: string
  records: number
}

export type PrivacyCountResult = {
  sections: PrivacyCountSection[]
  files: number
  bytes?: number
}

export type PrivacyEraseResult = {
  deleted: number
  anonymized: number
  retained: Array<{ table: string; count: number; reason: PrivacyRetainReason; retainedUntil: string | null }>
  touched: PrivacyRecordRef[]
  filesToDelete: string[]
}

export type PrivacyFindSubjectsOptions = {
  deadlineMs?: number
  markScanIncomplete?: () => void
}

export type PrivacyHandler = {
  findSubjects?(scope: PrivacyScope, lookup: PrivacyLookup, opts?: PrivacyFindSubjectsOptions): Promise<PrivacySubject[]>
  countSubject?(request: PrivacyRequest): Promise<PrivacyCountResult>
  exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult>
  eraseSubject?(request: PrivacyRequest, opts: { dryRun: boolean; prefer?: 'delete' | 'anonymize' }): Promise<PrivacyEraseResult>
  pruneExpired?(
    scope: PrivacyScope,
    olderThan: Date,
    opts: { dryRun: boolean; limit: number },
  ): Promise<{ deleted: number; anonymized: number; done: boolean }>
}

export type PrivacyDataClass = {
  id: string
  subjectKinds: string[]
  tables: string[]
  handler: string
  eraseMode: 'delete' | 'anonymize'
  retentionSetting?: string
  identifierKinds?: string[]
}

export type PrivacyModuleDeclaration = {
  dataClasses: PrivacyDataClass[]
  exemptTables?: Record<string, { reason: string }>
  identifierKinds?: PrivacyIdentifierKindDeclaration[]
}

export type ModulePrivacyDeclaration = PrivacyModuleDeclaration & {
  moduleId: string
}

export const privacyScopeSchema = z.object({
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid().optional(),
})

export const privacySubjectSchema = z.object({
  kind: z.string().regex(SUBJECT_KIND, 'subject kind must look like "<module>:<name>"'),
  id: z.string().min(1).max(200),
})

export const privacyIdentifierKindValueSchema = z
  .string()
  .min(1)
  .max(100)
  .refine(
    (value) => PLATFORM_PRIVACY_IDENTIFIER_KIND_SET.has(value) || MODULE_IDENTIFIER_KIND.test(value),
    'identifier kind must be a platform kind or "<moduleId>.<snake_name>"',
  )

export const privacyIdentifierSchema = z.object({
  kind: privacyIdentifierKindValueSchema,
  value: z.string().trim().min(1).max(500),
})

export const privacyLookupSchema = z.object({
  emails: z.array(z.string().trim().min(1)).optional(),
  phones: z.array(z.string().trim().min(1)).optional(),
  identifiers: z.array(privacyIdentifierSchema).optional(),
})

export function hasLookupValues(lookup: PrivacyLookup | undefined): boolean {
  if (!lookup) return false
  return Boolean(
    (lookup.emails && lookup.emails.length > 0) ||
      (lookup.phones && lookup.phones.length > 0) ||
      (lookup.identifiers && lookup.identifiers.length > 0),
  )
}

export const privacyRequestSchema = z
  .object({
    scope: privacyScopeSchema,
    subject: privacySubjectSchema.optional(),
    lookup: privacyLookupSchema.default({}),
  })
  .refine((value) => Boolean(value.subject) || hasLookupValues(value.lookup), {
    message: 'PrivacyRequest requires either subject or a non-empty lookup',
  })

export const privacyIdentifierKindDeclarationSchema = z.object({
  kind: z.string().regex(MODULE_IDENTIFIER_KIND, 'module identifier kind must look like "<moduleId>.<snake_name>"'),
  labelKey: z.string().min(1).max(200),
  normalize: z.enum(PRIVACY_IDENTIFIER_NORMALIZE_MODES).optional(),
  subjectKind: z.string().regex(SUBJECT_KIND, 'subjectKind must look like "<module>:<name>"').optional(),
})

export const privacyDataClassSchema = z.object({
  id: z.string().regex(CLASS_ID, 'class id must look like "<moduleId>.<snake_name>"'),
  subjectKinds: z.array(z.string().regex(SUBJECT_KIND, 'subject kind must look like "<module>:<name>"')),
  tables: z.array(z.string().regex(TABLE_NAME, 'table name must be snake_case')).min(1),
  handler: z.string().min(1).max(200),
  eraseMode: z.enum(['delete', 'anonymize']),
  retentionSetting: z.string().min(1).max(200).optional(),
  identifierKinds: z.array(privacyIdentifierKindValueSchema).optional(),
})

export const privacyModuleDeclarationSchema = z.object({
  dataClasses: z.array(privacyDataClassSchema),
  exemptTables: z
    .record(z.string().regex(TABLE_NAME, 'table name must be snake_case'), z.object({ reason: z.string().trim().min(1) }))
    .optional(),
  identifierKinds: z.array(privacyIdentifierKindDeclarationSchema).optional(),
})

export function normalizePrivacyIdentifierValue(
  value: string,
  mode: PrivacyIdentifierNormalizeMode = 'trim',
): string {
  const trimmed = value.trim()
  switch (mode) {
    case 'email':
      return trimmed.toLowerCase()
    case 'phone_e164': {
      const compact = trimmed.replace(/[\s\-().]/g, '')
      if (compact.startsWith('+')) {
        const digits = compact.slice(1).replace(/\D/g, '')
        return digits.length > 0 ? `+${digits}` : ''
      }
      if (compact.startsWith('00')) {
        const digits = compact.slice(2).replace(/\D/g, '')
        return digits.length > 0 ? `+${digits}` : ''
      }
      const digits = compact.replace(/\D/g, '')
      return digits
    }
    case 'upper_alnum':
      return trimmed.replace(/[^a-zA-Z0-9]/g, '').toUpperCase()
    case 'trim':
    default:
      return trimmed
  }
}

export function normalizePrivacyIdentifier(
  identifier: PrivacyIdentifier,
  normalizeModes?: ReadonlyMap<string, PrivacyIdentifierNormalizeMode>,
): PrivacyIdentifier {
  const mode = normalizeModes?.get(identifier.kind) ?? PLATFORM_NORMALIZE_MAP.get(identifier.kind) ?? 'trim'
  return {
    kind: identifier.kind,
    value: normalizePrivacyIdentifierValue(identifier.value, mode),
  }
}

export function extractLookupIdentifiers(
  lookup: PrivacyLookup | undefined,
  normalizeModes?: ReadonlyMap<string, PrivacyIdentifierNormalizeMode>,
): PrivacyIdentifier[] {
  if (!lookup) return []
  const seen = new Set<string>()
  const result: PrivacyIdentifier[] = []
  const push = (raw: PrivacyIdentifier) => {
    const normalized = normalizePrivacyIdentifier(raw, normalizeModes)
    if (!normalized.value) return
    const dedupeKey = `${normalized.kind}\0${normalized.value}`
    if (seen.has(dedupeKey)) return
    seen.add(dedupeKey)
    result.push(normalized)
  }
  for (const email of lookup.emails ?? []) {
    push({ kind: 'email', value: email })
  }
  for (const phone of lookup.phones ?? []) {
    push({ kind: 'phone', value: phone })
  }
  for (const entry of lookup.identifiers ?? []) {
    push(entry)
  }
  return result
}

export function getLookupValuesByKind(
  lookup: PrivacyLookup | undefined,
  kind: string,
  normalizeModes?: ReadonlyMap<string, PrivacyIdentifierNormalizeMode>,
): string[] {
  return extractLookupIdentifiers(lookup, normalizeModes)
    .filter((entry) => entry.kind === kind)
    .map((entry) => entry.value)
}

export function validatePrivacyDeclaration(moduleId: string, declaration: unknown): PrivacyModuleDeclaration {
  if (!SNAKE_SEGMENT.test(moduleId)) {
    throw new Error(`[privacy] Invalid module id "${moduleId}"`)
  }
  const parsed = privacyModuleDeclarationSchema.safeParse(declaration)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw new Error(
      `[privacy] Invalid declaration in module "${moduleId}": ${issue?.path.join('.') || '(root)'} ${issue?.message ?? ''}`.trim(),
    )
  }
  const value = parsed.data as PrivacyModuleDeclaration
  const claimedTables = new Map<string, string>()
  const seenClassIds = new Set<string>()

  for (const dataClass of value.dataClasses) {
    if (!dataClass.id.startsWith(`${moduleId}.`)) {
      throw new Error(`[privacy] Data class "${dataClass.id}" must be prefixed with its module id "${moduleId}."`)
    }
    if (seenClassIds.has(dataClass.id)) {
      throw new Error(`[privacy] Duplicate data class id "${dataClass.id}" in module "${moduleId}"`)
    }
    seenClassIds.add(dataClass.id)
    for (const table of dataClass.tables) {
      const previous = claimedTables.get(table)
      if (previous) {
        throw new Error(`[privacy] Table "${table}" is claimed by both "${previous}" and "${dataClass.id}"`)
      }
      claimedTables.set(table, dataClass.id)
    }
  }

  for (const table of Object.keys(value.exemptTables ?? {})) {
    if (claimedTables.has(table)) {
      throw new Error(`[privacy] Table "${table}" is both exempt and claimed by "${claimedTables.get(table)}"`)
    }
  }

  const seenIdentifierKinds = new Set<string>()
  for (const kindDecl of value.identifierKinds ?? []) {
    if (!kindDecl.kind.startsWith(`${moduleId}.`)) {
      throw new Error(
        `[privacy] Identifier kind "${kindDecl.kind}" must be prefixed with its module id "${moduleId}."`,
      )
    }
    if (seenIdentifierKinds.has(kindDecl.kind)) {
      throw new Error(`[privacy] Duplicate identifier kind "${kindDecl.kind}" in module "${moduleId}"`)
    }
    seenIdentifierKinds.add(kindDecl.kind)
  }

  return value
}

export function collectPrivacyDeclarations(
  entries: Array<{ moduleId: string; declaration: unknown }>,
): ModulePrivacyDeclaration[] {
  const classOwners = new Map<string, string>()
  const tableOwners = new Map<string, string>()
  const kindOwners = new Map<string, string>()
  const result: ModulePrivacyDeclaration[] = []

  for (const entry of entries) {
    const declaration = validatePrivacyDeclaration(entry.moduleId, entry.declaration)
    for (const dataClass of declaration.dataClasses) {
      const previousClassOwner = classOwners.get(dataClass.id)
      if (previousClassOwner) {
        throw new Error(
          `[privacy] Duplicate data class id "${dataClass.id}" declared by "${previousClassOwner}" and "${entry.moduleId}"`,
        )
      }
      classOwners.set(dataClass.id, entry.moduleId)
      for (const table of dataClass.tables) {
        const previousTableOwner = tableOwners.get(table)
        if (previousTableOwner) {
          throw new Error(
            `[privacy] Table "${table}" is claimed twice ("${previousTableOwner}" and "${dataClass.id}")`,
          )
        }
        tableOwners.set(table, dataClass.id)
      }
    }
    for (const kindDecl of declaration.identifierKinds ?? []) {
      const previousKindOwner = kindOwners.get(kindDecl.kind)
      if (previousKindOwner) {
        throw new Error(
          `[privacy] Duplicate identifier kind "${kindDecl.kind}" declared by "${previousKindOwner}" and "${entry.moduleId}"`,
        )
      }
      kindOwners.set(kindDecl.kind, entry.moduleId)
    }
    result.push({ moduleId: entry.moduleId, ...declaration })
  }

  return result
}

export function getPrivacyDeclarations(
  modules: ReadonlyArray<{ id: string; privacy?: PrivacyModuleDeclaration }>,
): ModulePrivacyDeclaration[] {
  return collectPrivacyDeclarations(
    modules
      .filter((mod) => mod.privacy !== undefined && mod.privacy !== null)
      .map((mod) => ({ moduleId: mod.id, declaration: mod.privacy })),
  )
}

export const DEFAULT_PRIVACY_CUSTOM_FIELD_ENTITY_TO_SUBJECT_KIND: Readonly<Record<string, string>> = {
  'customers:customer_entity': 'customers:person',
  'auth:user': 'auth:user',
  'customer_accounts:customer_user': 'customer_accounts:user',
  'staff:staff_team_member': 'staff:team_member',
}

export type PrivacyEntitySubjectLink = {
  /** Entity id stored in `custom_field_values.entity_id` (for example `customers:customer_person_profile`). */
  entityId: string
  /** Canonical privacy subject kind (for example `customers:person`). */
  subjectKind: string
  /** Resolve all scoped record IDs of `entityId` belonging to `subjectId`. */
  resolveRecordIdsForSubject: (
    em: unknown,
    scope: PrivacyScope,
    subjectId: string,
  ) => Promise<string[]>
  /** Map matched `entityId` record IDs back to their canonical in-scope `subjectId`. */
  resolveSubjectIdsForRecords: (
    em: unknown,
    scope: PrivacyScope,
    recordIds: readonly string[],
  ) => Promise<Map<string, string>>
}

const PRIVACY_ENTITY_SUBJECT_LINKS_KEY = '__openMercatoPrivacyEntitySubjectLinks'

type GlobalPrivacyLinksStore = typeof globalThis & {
  [PRIVACY_ENTITY_SUBJECT_LINKS_KEY]?: Map<string, PrivacyEntitySubjectLink>
}

function getPrivacyEntitySubjectLinksMap(): Map<string, PrivacyEntitySubjectLink> {
  const store = globalThis as GlobalPrivacyLinksStore
  if (!store[PRIVACY_ENTITY_SUBJECT_LINKS_KEY]) {
    store[PRIVACY_ENTITY_SUBJECT_LINKS_KEY] = new Map<string, PrivacyEntitySubjectLink>()
  }
  return store[PRIVACY_ENTITY_SUBJECT_LINKS_KEY]
}

export function registerPrivacyEntitySubjectLink(link: PrivacyEntitySubjectLink): void {
  getPrivacyEntitySubjectLinksMap().set(link.entityId, link)
}

export function unregisterPrivacyEntitySubjectLink(entityId: string): void {
  getPrivacyEntitySubjectLinksMap().delete(entityId)
}

export function getPrivacyEntitySubjectLinks(): readonly PrivacyEntitySubjectLink[] {
  return Array.from(getPrivacyEntitySubjectLinksMap().values())
}

export function getSupportedPrivacyCustomFieldEntityIds(): string[] {
  const ids = new Set<string>(Object.keys(DEFAULT_PRIVACY_CUSTOM_FIELD_ENTITY_TO_SUBJECT_KIND))
  for (const link of getPrivacyEntitySubjectLinksMap().values()) {
    ids.add(link.entityId)
  }
  return Array.from(ids).sort((a, b) => a.localeCompare(b))
}
