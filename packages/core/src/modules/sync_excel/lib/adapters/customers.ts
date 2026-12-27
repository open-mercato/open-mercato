import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { extractPhoneDigits, validatePhoneNumber } from '@open-mercato/shared/lib/phone'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { buildAttachmentAccessAuth, type AttachmentService, type OpenedScopedAttachment } from '@open-mercato/core/modules/attachments'
import type {
  DataMapping,
  DataSyncAdapter,
  ImportBatch,
  ImportItem,
  TenantScope,
} from '../../../data_sync/lib/adapter'
import type { ExternalIdMappingService } from '../../../data_sync/lib/id-mapping'
import { requireRunInput } from '../../../data_sync/lib/run-input'
import { SyncMapping } from '../../../data_sync/data/entities'
import { CustomerAddress, CustomerEntity } from '../../../customers/data/entities'
import { CustomFieldDef } from '../../../entities/data/entities'
import { SyncExcelUpload } from '../../data/entities'
import {
  parseCsvDocumentBatches,
  parseCsvStreamMetadata,
  type CsvPreviewRow,
  type CsvPreviewRowValues,
} from '../parser'
import {
  assertResolvedSyncExcelMapping,
  buildHeaderPositionsMap,
  normalizeCsvHeaderLabel,
  type ResolvedSyncExcelMapping,
  type SyncExcelDataMapping,
} from '../source-mapping'
import { createCursor, scopedSyncExcelUpload } from '../upload-storage'
import { ConcurrentPersonCreated, personExists, preparePersonIdentity } from '../person-identity'
import { E } from '#generated/entities.ids.generated'

type SyncExcelCursor = {
  uploadId: string
  offset: number
}

type Container = Awaited<ReturnType<typeof createRequestContainer>>

const CUSTOMER_IMPORT_COVERAGE_ENTITY_TYPES = [
  E.customers.customer_entity,
  E.customers.customer_person_profile,
  E.customers.customer_address,
]

type PersonFieldValues = {
  externalId?: string | null
  firstName?: string | null
  lastName?: string | null
  displayName?: string | null
  primaryEmail?: string | null
  primaryPhone?: string | null
  jobTitle?: string | null
  status?: string | null
  source?: string | null
  description?: string | null
}

type AddressFieldValues = {
  name?: string | null
  purpose?: string | null
  companyName?: string | null
  addressLine1?: string | null
  addressLine2?: string | null
  buildingNumber?: string | null
  flatNumber?: string | null
  city?: string | null
  region?: string | null
  postalCode?: string | null
  country?: string | null
  latitude?: number | null
  longitude?: number | null
}

type PersonRowValues = {
  values: PersonFieldValues
  customFields: Record<string, unknown>
  addressValues: AddressFieldValues
}

type ImportCustomFieldDefinition = {
  key: string
  kind: string
  entityId: string
  organizationId?: string | null
  tenantId?: string | null
  updatedAt?: Date | string | null
}

type EmailDedupeIndex = {
  byEmail: Map<string, Set<string>>
  byPerson: Map<string, string>
}

type BuiltPersonPayload = {
  values: PersonFieldValues
  customFields: Record<string, unknown>
  addressValues: AddressFieldValues
  createInput: {
    organizationId: string
    tenantId: string
    firstName: string
    lastName: string
    displayName: string
    primaryEmail?: string
    primaryPhone?: string
    jobTitle?: string
    status?: string
    source?: string
    description?: string
    customFields?: Record<string, unknown>
  } | null
  updateInput: {
    organizationId: string
    tenantId: string
    primaryEmail?: string
    primaryPhone?: string
    jobTitle?: string
    status?: string
    source?: string
    description?: string
    firstName?: string
    lastName?: string
    displayName?: string
    customFields?: Record<string, unknown>
  }
  sourceIdentifier: string | null
}

function normalizeOptionalString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeEmail(value: unknown): string | null {
  const normalized = normalizeOptionalString(value)
  return normalized ? normalized.toLowerCase() : null
}

const COUNTRY_DIAL_CODES: Record<string, string> = {
  canada: '1',
  england: '44',
  greatbritain: '44',
  poland: '48',
  scotland: '44',
  uk: '44',
  unitedkingdom: '44',
  unitedstates: '1',
  unitedstatesofamerica: '1',
  usa: '1',
  wales: '44',
}

function normalizeCountryKey(value: unknown): string | null {
  const normalized = normalizeOptionalString(value)
  if (!normalized) return null
  return normalized.toLowerCase().replace(/[^a-z]/g, '')
}

function resolveCountryDialCode(
  row: CsvPreviewRow | CsvPreviewRowValues,
  mappedCountry: string | null | undefined,
  headers?: string[],
): string | null {
  const countryCandidates: Array<string | null | undefined> = [mappedCountry]
  if (Array.isArray(row)) {
    if (headers) {
      const positionsByHeader = buildHeaderPositionsMap(headers)
      for (const candidateHeader of ['Country', 'country', 'Country/Region', 'country/region']) {
        const positions = positionsByHeader.get(candidateHeader)
        if (positions && positions.length === 1) {
          countryCandidates.push(row[positions[0]])
        }
      }
    }
  } else {
    countryCandidates.push(
      row.Country,
      row.country,
      row['Country/Region'],
      row['country/region'],
    )
  }

  for (const candidate of countryCandidates) {
    const countryKey = normalizeCountryKey(candidate)
    if (!countryKey) continue
    const dialCode = COUNTRY_DIAL_CODES[countryKey]
    if (dialCode) return dialCode
  }

  return null
}

function stripPhoneExtension(value: string): string {
  return value
    .replace(/\s*(ext\.?|extension|x)\s*\d+$/i, '')
    .replace(/^\+\s+/, '+')
    .replace(/\s+/g, ' ')
    .trim()
}

function normalizeImportedPhone(
  value: unknown,
  row: CsvPreviewRow | CsvPreviewRowValues,
  mappedCountry: string | null | undefined,
  headers?: string[],
): string | null {
  const normalized = normalizeOptionalString(value)
  if (!normalized) return null

  const directValidation = validatePhoneNumber(normalized)
  if (directValidation.valid) {
    return directValidation.normalized
  }

  const sanitized = stripPhoneExtension(normalized)
  const sanitizedValidation = validatePhoneNumber(sanitized)
  if (sanitizedValidation.valid) {
    return sanitizedValidation.normalized
  }

  const digits = extractPhoneDigits(sanitized)
  if (!digits) return null

  if (digits.length >= 9 && digits.length <= 15 && sanitized.startsWith('00')) {
    const internationalCandidate = `+${digits.slice(2)}`
    const internationalValidation = validatePhoneNumber(internationalCandidate)
    if (internationalValidation.valid) {
      return internationalValidation.normalized
    }
  }

  const dialCode = resolveCountryDialCode(row, mappedCountry, headers)
  if (!dialCode) return null

  let nationalDigits = digits
  if (nationalDigits.startsWith(dialCode)) {
    nationalDigits = nationalDigits.slice(dialCode.length)
  } else {
    nationalDigits = nationalDigits.replace(/^0+/, '')
  }

  if (!nationalDigits) return null

  const localizedCandidate = `+${dialCode}${nationalDigits}`
  const localizedValidation = validatePhoneNumber(localizedCandidate)
  return localizedValidation.valid ? localizedValidation.normalized : null
}

function normalizeOptionalNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null
  }
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? parsed : null
}

function normalizeCustomFieldDate(value: string): string | null {
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return null
  return parsed.toISOString().slice(0, 10)
}

function normalizeCustomFieldBoolean(value: string): boolean | null {
  const normalized = value.trim().toLowerCase()
  if (['true', '1', 'yes', 'y', 't', 'tak'].includes(normalized)) return true
  if (['false', '0', 'no', 'n', 'f', 'nie'].includes(normalized)) return false
  return null
}

function coerceCustomFieldValue(
  key: string,
  value: unknown,
  definitions: Map<string, ImportCustomFieldDefinition>,
): { ok: true; value: unknown } | { ok: false; error: string } {
  if (typeof value === 'string' && value.trim().length === 0) {
    return { ok: true, value: null }
  }

  const definition = definitions.get(key)
  if (!definition) {
    return { ok: true, value: typeof value === 'string' ? value.trim() : value }
  }

  if (value === null || value === undefined) {
    return { ok: true, value: null }
  }

  const text = typeof value === 'string' ? value.trim() : String(value)
  if (text.length === 0) {
    return { ok: true, value: null }
  }

  const kind = definition.kind.toLowerCase()
  if (kind === 'boolean') {
    const booleanValue = normalizeCustomFieldBoolean(text)
    if (booleanValue === null) {
      return { ok: false, error: `Custom field "${key}" expects a boolean value.` }
    }
    return { ok: true, value: booleanValue }
  }

  if (kind === 'integer') {
    const numberValue = Number(text)
    if (!Number.isInteger(numberValue)) {
      return { ok: false, error: `Custom field "${key}" expects an integer value.` }
    }
    return { ok: true, value: numberValue }
  }

  if (kind === 'float' || kind === 'currency' || kind === 'number') {
    const numberValue = Number(text)
    if (!Number.isFinite(numberValue)) {
      return { ok: false, error: `Custom field "${key}" expects a number value.` }
    }
    return { ok: true, value: numberValue }
  }

  if (kind === 'date' || kind === 'datetime') {
    const dateValue = normalizeCustomFieldDate(text)
    if (!dateValue) {
      return { ok: false, error: `Custom field "${key}" expects a date value.` }
    }
    return { ok: true, value: dateValue }
  }

  return { ok: true, value: text }
}

function coerceCustomFields(
  values: Record<string, unknown>,
  definitions: Map<string, ImportCustomFieldDefinition>,
): { ok: true; values: Record<string, unknown> } | { ok: false; error: string } {
  const coerced: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(values)) {
    const result = coerceCustomFieldValue(key, value, definitions)
    if (!result.ok) return result
    coerced[key] = result.value
  }
  return { ok: true, values: coerced }
}

function customFieldDefinitionScopeScore(definition: ImportCustomFieldDefinition): number {
  return (definition.tenantId ? 2 : 0) + (definition.organizationId ? 1 : 0)
}

function customFieldDefinitionUpdatedAt(definition: ImportCustomFieldDefinition): number {
  if (!definition.updatedAt) return 0
  const value = definition.updatedAt instanceof Date
    ? definition.updatedAt.getTime()
    : new Date(definition.updatedAt).getTime()
  return Number.isFinite(value) ? value : 0
}

function preferCustomFieldDefinition(
  current: ImportCustomFieldDefinition | undefined,
  candidate: ImportCustomFieldDefinition,
): boolean {
  if (!current) return true
  const candidateScore = customFieldDefinitionScopeScore(candidate)
  const currentScore = customFieldDefinitionScopeScore(current)
  if (candidateScore !== currentScore) return candidateScore > currentScore
  return customFieldDefinitionUpdatedAt(candidate) >= customFieldDefinitionUpdatedAt(current)
}

async function loadImportCustomFieldDefinitions(
  em: EntityManager,
  scope: TenantScope,
): Promise<Map<string, ImportCustomFieldDefinition>> {
  const definitions = await findWithDecryption(
    em,
    CustomFieldDef,
    {
      entityId: { $in: [E.customers.customer_entity, E.customers.customer_person_profile] as string[] },
      deletedAt: null,
      isActive: true,
      $and: [
        { $or: [{ tenantId: scope.tenantId }, { tenantId: null }] },
        { $or: [{ organizationId: scope.organizationId }, { organizationId: null }] },
      ],
    },
    undefined,
    scope,
  )

  const byKey = new Map<string, ImportCustomFieldDefinition>()
  for (const definition of definitions) {
    const candidate: ImportCustomFieldDefinition = {
      key: definition.key,
      kind: definition.kind,
      entityId: definition.entityId,
      organizationId: definition.organizationId ?? null,
      tenantId: definition.tenantId ?? null,
      updatedAt: definition.updatedAt ?? null,
    }
    if (preferCustomFieldDefinition(byKey.get(candidate.key), candidate)) {
      byKey.set(candidate.key, candidate)
    }
  }
  return byKey
}

function buildCommandContext(container: Container, scope: TenantScope): CommandRuntimeContext {
  return {
    container,
    auth: null,
    organizationScope: {
      selectedId: scope.organizationId,
      filterIds: [scope.organizationId],
      allowedIds: [scope.organizationId],
      tenantId: scope.tenantId,
    },
    selectedOrganizationId: scope.organizationId,
    organizationIds: [scope.organizationId],
  }
}

export { createCursor } from '../upload-storage'

export function parseCursor(value: string | null | undefined): SyncExcelCursor | null {
  if (!value) return null
  try {
    const parsed = JSON.parse(value) as Partial<SyncExcelCursor> | null
    if (!parsed || typeof parsed !== 'object') return null
    if (typeof parsed.uploadId !== 'string' || parsed.uploadId.trim().length === 0) return null
    if (typeof parsed.offset !== 'number' || !Number.isFinite(parsed.offset) || parsed.offset < 0) return null
    return {
      uploadId: parsed.uploadId,
      offset: parsed.offset,
    }
  } catch {
    return null
  }
}

function mapRowValues(
  row: CsvPreviewRow | CsvPreviewRowValues,
  mapping: SyncExcelDataMapping,
  options?: {
    headers?: string[]
    resolvedMapping?: Extract<ResolvedSyncExcelMapping, { ok: true }>
  },
): PersonRowValues {
  const values: PersonFieldValues = {}
  const customFields: Record<string, unknown> = {}
  const addressValues: AddressFieldValues = {}
  const resolved = options?.resolvedMapping
    ?? (options?.headers ? assertResolvedSyncExcelMapping(options.headers, mapping) : null)
  const entries = resolved
    ? resolved.fields
    : mapping.fields.map((field) => ({ field, columnIndex: null as number | null }))

  const readFieldValue = (field: (typeof mapping.fields)[number], columnIndex: number | null): string | null | undefined => {
    if (Array.isArray(row)) {
      if (columnIndex === null) return undefined
      return row[columnIndex]
    }
    if (resolved) {
      if (columnIndex === null) return undefined
      const rawHeader = options?.headers?.[columnIndex]
      const header = rawHeader !== undefined ? normalizeCsvHeaderLabel(rawHeader, columnIndex) : field.externalField
      return Object.prototype.hasOwnProperty.call(row, header) ? row[header] : undefined
    }
    return Object.prototype.hasOwnProperty.call(row, field.externalField) ? row[field.externalField] : undefined
  }

  let pendingPhoneRaw: string | null = null

  for (const { field, columnIndex } of entries) {
    if (field.mappingKind === 'ignore') continue
    const rawValue = readFieldValue(field, columnIndex)
    if (rawValue === undefined || rawValue === null) continue
    if (field.mappingKind === 'custom_field' || field.localField.startsWith('cf:')) {
      const customFieldKey = field.localField.startsWith('cf:') ? field.localField.slice(3) : field.localField
      if (customFieldKey.trim().length > 0) {
        customFields[customFieldKey] = rawValue
      }
      continue
    }

    if (field.localField === 'person.externalId') {
      values.externalId = normalizeOptionalString(rawValue)
      continue
    }
    if (field.localField === 'person.firstName') {
      values.firstName = normalizeOptionalString(rawValue)
      continue
    }
    if (field.localField === 'person.lastName') {
      values.lastName = normalizeOptionalString(rawValue)
      continue
    }
    if (field.localField === 'person.displayName') {
      values.displayName = normalizeOptionalString(rawValue)
      continue
    }
    if (field.localField === 'person.primaryEmail') {
      values.primaryEmail = normalizeEmail(rawValue)
      continue
    }
    if (field.localField === 'person.primaryPhone') {
      pendingPhoneRaw = rawValue
      continue
    }
    if (field.localField === 'person.jobTitle') {
      values.jobTitle = normalizeOptionalString(rawValue)
      continue
    }
    if (field.localField === 'person.status') {
      values.status = normalizeOptionalString(rawValue)
      continue
    }
    if (field.localField === 'person.source') {
      values.source = normalizeOptionalString(rawValue)
      continue
    }
    if (field.localField === 'person.description') {
      values.description = normalizeOptionalString(rawValue)
      continue
    }

    if (field.localField === 'address.name') {
      addressValues.name = normalizeOptionalString(rawValue)
      continue
    }
    if (field.localField === 'address.purpose') {
      addressValues.purpose = normalizeOptionalString(rawValue)
      continue
    }
    if (field.localField === 'address.companyName') {
      addressValues.companyName = normalizeOptionalString(rawValue)
      continue
    }
    if (field.localField === 'address.addressLine1') {
      addressValues.addressLine1 = normalizeOptionalString(rawValue)
      continue
    }
    if (field.localField === 'address.addressLine2') {
      addressValues.addressLine2 = normalizeOptionalString(rawValue)
      continue
    }
    if (field.localField === 'address.buildingNumber') {
      addressValues.buildingNumber = normalizeOptionalString(rawValue)
      continue
    }
    if (field.localField === 'address.flatNumber') {
      addressValues.flatNumber = normalizeOptionalString(rawValue)
      continue
    }
    if (field.localField === 'address.city') {
      addressValues.city = normalizeOptionalString(rawValue)
      continue
    }
    if (field.localField === 'address.region') {
      addressValues.region = normalizeOptionalString(rawValue)
      continue
    }
    if (field.localField === 'address.postalCode') {
      addressValues.postalCode = normalizeOptionalString(rawValue)
      continue
    }
    if (field.localField === 'address.country') {
      addressValues.country = normalizeOptionalString(rawValue)
      continue
    }
    if (field.localField === 'address.latitude') {
      addressValues.latitude = normalizeOptionalNumber(rawValue)
      continue
    }
    if (field.localField === 'address.longitude') {
      addressValues.longitude = normalizeOptionalNumber(rawValue)
    }
  }

  if (pendingPhoneRaw !== null) {
    values.primaryPhone = normalizeImportedPhone(pendingPhoneRaw, row, addressValues.country, options?.headers)
  }

  return {
    values,
    customFields,
    addressValues,
  }
}

function derivePersonNames(values: PersonFieldValues): { firstName: string; lastName: string; displayName: string } | null {
  const firstName = values.firstName ?? null
  const lastName = values.lastName ?? null
  const explicitDisplayName = values.displayName ?? null

  if (firstName && lastName) {
    return {
      firstName,
      lastName,
      displayName: explicitDisplayName ?? `${firstName} ${lastName}`.trim(),
    }
  }

  if (explicitDisplayName) {
    const parts = explicitDisplayName.split(/\s+/).filter((part) => part.length > 0)
    if (parts.length >= 2) {
      return {
        firstName: firstName ?? parts.slice(0, -1).join(' '),
        lastName: lastName ?? parts.at(-1) ?? explicitDisplayName,
        displayName: explicitDisplayName,
      }
    }
    return {
      firstName: firstName ?? explicitDisplayName,
      lastName: lastName ?? explicitDisplayName,
      displayName: explicitDisplayName,
    }
  }

  return null
}

export function buildPersonPayload(
  row: CsvPreviewRow | CsvPreviewRowValues,
  mapping: SyncExcelDataMapping,
  scope: TenantScope,
  options?: {
    headers?: string[]
    resolvedMapping?: Extract<ResolvedSyncExcelMapping, { ok: true }>
  },
): BuiltPersonPayload {
  const { values, customFields, addressValues } = mapRowValues(row, mapping, options)
  const derivedNames = derivePersonNames(values)
  const sourceIdentifier = values.externalId ?? values.primaryEmail ?? values.displayName ?? null

  const updateInput: BuiltPersonPayload['updateInput'] = {
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
  }

  if (values.primaryEmail) updateInput.primaryEmail = values.primaryEmail
  if (values.primaryPhone) updateInput.primaryPhone = values.primaryPhone
  if (values.jobTitle) updateInput.jobTitle = values.jobTitle
  if (values.status) updateInput.status = values.status
  if (values.source) updateInput.source = values.source
  if (values.description) updateInput.description = values.description
  if (derivedNames?.firstName) updateInput.firstName = derivedNames.firstName
  if (derivedNames?.lastName) updateInput.lastName = derivedNames.lastName
  if (derivedNames?.displayName) updateInput.displayName = derivedNames.displayName

  if (!derivedNames) {
    return {
      values,
      customFields,
      addressValues,
      createInput: null,
      updateInput,
      sourceIdentifier,
    }
  }

  return {
    values,
    customFields,
    addressValues,
    createInput: {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      firstName: derivedNames.firstName,
      lastName: derivedNames.lastName,
      displayName: derivedNames.displayName,
      ...(values.primaryEmail ? { primaryEmail: values.primaryEmail } : {}),
      ...(values.primaryPhone ? { primaryPhone: values.primaryPhone } : {}),
      ...(values.jobTitle ? { jobTitle: values.jobTitle } : {}),
      ...(values.status ? { status: values.status } : {}),
      ...(values.source ? { source: values.source } : {}),
      ...(values.description ? { description: values.description } : {}),
    },
    updateInput,
    sourceIdentifier,
  }
}

function hasAddressValues(addressValues: AddressFieldValues): boolean {
  return Object.values(addressValues).some((value) => value !== null && value !== undefined)
}

function buildAddressCreateInput(addressValues: AddressFieldValues, entityId: string, scope: TenantScope) {
  if (!addressValues.addressLine1) return null

  return {
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    entityId,
    addressLine1: addressValues.addressLine1,
    isPrimary: true,
    ...(addressValues.name ? { name: addressValues.name } : {}),
    ...(addressValues.purpose ? { purpose: addressValues.purpose } : {}),
    ...(addressValues.companyName ? { companyName: addressValues.companyName } : {}),
    ...(addressValues.addressLine2 ? { addressLine2: addressValues.addressLine2 } : {}),
    ...(addressValues.buildingNumber ? { buildingNumber: addressValues.buildingNumber } : {}),
    ...(addressValues.flatNumber ? { flatNumber: addressValues.flatNumber } : {}),
    ...(addressValues.city ? { city: addressValues.city } : {}),
    ...(addressValues.region ? { region: addressValues.region } : {}),
    ...(addressValues.postalCode ? { postalCode: addressValues.postalCode } : {}),
    ...(addressValues.country ? { country: addressValues.country } : {}),
    ...(addressValues.latitude !== null && addressValues.latitude !== undefined ? { latitude: addressValues.latitude } : {}),
    ...(addressValues.longitude !== null && addressValues.longitude !== undefined ? { longitude: addressValues.longitude } : {}),
  }
}

async function upsertPrimaryAddress(params: {
  entityId: string
  addressValues: AddressFieldValues
  scope: TenantScope
  commandBus: CommandBus
  commandContext: CommandRuntimeContext
  em: EntityManager
}): Promise<void> {
  if (!hasAddressValues(params.addressValues)) return
  if (!params.addressValues.addressLine1) return

  const [existingPrimaryAddress] = await findWithDecryption(
    params.em,
    CustomerAddress,
    {
      entity: params.entityId,
      organizationId: params.scope.organizationId,
      tenantId: params.scope.tenantId,
      isPrimary: true,
    },
    {
      orderBy: {
        createdAt: 'asc',
      },
      limit: 1,
    },
    params.scope,
  )

  if (existingPrimaryAddress) {
    await params.commandBus.execute('customers.addresses.update', {
      input: {
        id: existingPrimaryAddress.id,
        isPrimary: true,
        ...(params.addressValues.name ? { name: params.addressValues.name } : {}),
        ...(params.addressValues.purpose ? { purpose: params.addressValues.purpose } : {}),
        ...(params.addressValues.companyName ? { companyName: params.addressValues.companyName } : {}),
        ...(params.addressValues.addressLine1 ? { addressLine1: params.addressValues.addressLine1 } : {}),
        ...(params.addressValues.addressLine2 ? { addressLine2: params.addressValues.addressLine2 } : {}),
        ...(params.addressValues.buildingNumber ? { buildingNumber: params.addressValues.buildingNumber } : {}),
        ...(params.addressValues.flatNumber ? { flatNumber: params.addressValues.flatNumber } : {}),
        ...(params.addressValues.city ? { city: params.addressValues.city } : {}),
        ...(params.addressValues.region ? { region: params.addressValues.region } : {}),
        ...(params.addressValues.postalCode ? { postalCode: params.addressValues.postalCode } : {}),
        ...(params.addressValues.country ? { country: params.addressValues.country } : {}),
        ...(params.addressValues.latitude !== null && params.addressValues.latitude !== undefined
          ? { latitude: params.addressValues.latitude }
          : {}),
        ...(params.addressValues.longitude !== null && params.addressValues.longitude !== undefined
          ? { longitude: params.addressValues.longitude }
          : {}),
      },
      ctx: params.commandContext,
    })
    return
  }

  const createInput = buildAddressCreateInput(params.addressValues, params.entityId, params.scope)
  if (!createInput) return

  await params.commandBus.execute('customers.addresses.create', {
    input: createInput,
    ctx: params.commandContext,
  })
}

async function loadStoredMapping(em: EntityManager, entityType: string, scope: TenantScope): Promise<DataMapping> {
  const stored = await findOneWithDecryption(
    em,
    SyncMapping,
    {
      integrationId: 'sync_excel',
      entityType,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
    },
    undefined,
    scope,
  )

  if (stored?.mapping && typeof stored.mapping === 'object') {
    return stored.mapping as unknown as DataMapping
  }

  return {
    entityType,
    fields: [],
    matchStrategy: 'custom',
  }
}

async function resolveUpload(em: EntityManager, runId: string | undefined, cursor: SyncExcelCursor | null, scope: TenantScope): Promise<SyncExcelUpload | null> {
  if (runId) {
    const uploadByRun = await findOneWithDecryption(
      em,
      SyncExcelUpload,
      {
        syncRunId: runId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
      },
      undefined,
      scope,
    )
    if (uploadByRun) return uploadByRun
  }

  if (cursor?.uploadId) {
    return findOneWithDecryption(
      em,
      SyncExcelUpload,
      {
        id: cursor.uploadId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
      },
      undefined,
      scope,
    )
  }

  return null
}

function rememberEmail(index: EmailDedupeIndex, personId: string, email: string): void {
  const previous = index.byPerson.get(personId)
  if (previous === email) return
  if (previous) {
    const matches = index.byEmail.get(previous)
    matches?.delete(personId)
    if (!matches?.size) index.byEmail.delete(previous)
  }
  const matches = index.byEmail.get(email) ?? new Set<string>()
  matches.add(personId)
  index.byEmail.set(email, matches)
  index.byPerson.set(personId, email)
}

async function resolvePersonIdentity(params: {
  em: EntityManager
  externalIdMappingService: ExternalIdMappingService
  externalId: string | null | undefined
  email: string | null | undefined
  emailDedupeIndex: EmailDedupeIndex
  scope: TenantScope
  matchStrategy: DataMapping['matchStrategy']
}): Promise<{ id: string | null } | { errorCode: string; errorMessage: string }> {
  if (!params.email && !params.externalId) {
    const { translate } = await resolveTranslations()
    return {
      errorCode: 'sync_excel.missing_identity',
      errorMessage: translate('sync_excel.import.errors.missingIdentity', 'Provide an email address or source record ID for this row.'),
    }
  }

  const emailMatches = params.email ? params.emailDedupeIndex.byEmail.get(params.email) : undefined
  if (emailMatches && emailMatches.size > 1) {
    const { translate } = await resolveTranslations()
    return {
      errorCode: 'sync_excel.ambiguous_email',
      errorMessage: translate('sync_excel.import.errors.ambiguousEmail', 'Multiple people use this email address. Resolve the duplicate before retrying.'),
    }
  }
  const emailId = emailMatches?.values().next().value ?? null
  let externalMatch: string | null = null
  if (params.externalId) {
    const mappedLocalId = await params.externalIdMappingService.lookupLocalId(
      'sync_excel',
      'customers.person',
      params.externalId,
      params.scope,
    )
    if (mappedLocalId && await personExists(params.em, mappedLocalId, params.scope)) externalMatch = mappedLocalId
  }

  if (externalMatch && emailId && externalMatch !== emailId) {
    const { translate } = await resolveTranslations()
    return {
      errorCode: 'sync_excel.identity_conflict',
      errorMessage: translate('sync_excel.import.errors.identityConflict', 'The source record ID and email address match different people. Correct the row before retrying.'),
    }
  }
  if (params.matchStrategy === 'email' && params.email) {
    if (!emailId && externalMatch) {
      const { translate } = await resolveTranslations()
      return {
        errorCode: 'sync_excel.email_mismatch',
        errorMessage: translate('sync_excel.import.errors.emailMismatch', 'The email does not match the person linked to this source record ID. Check the email or select source record ID matching to change it.'),
      }
    }
    return { id: emailId }
  }
  return { id: externalMatch ?? emailId }
}

function mappingHasEmailField(mapping: DataMapping): boolean {
  return mapping.fields.some((field) => field.mappingKind !== 'ignore' && field.localField === 'person.primaryEmail')
}

async function buildEmailDedupeIndex(params: {
  em: EntityManager
  mapping: DataMapping
  scope: TenantScope
}): Promise<EmailDedupeIndex> {
  const index: EmailDedupeIndex = { byEmail: new Map(), byPerson: new Map() }
  if (!mappingHasEmailField(params.mapping)) return index

  const candidates = await findWithDecryption(
    params.em,
    CustomerEntity,
    {
      kind: 'person',
      organizationId: params.scope.organizationId,
      tenantId: params.scope.tenantId,
      deletedAt: null,
      isActive: true,
    },
    {
      orderBy: {
        createdAt: 'asc',
      },
    },
    params.scope,
  )

  for (const candidate of candidates) {
    const email = normalizeEmail(candidate.primaryEmail)
    if (email) rememberEmail(index, candidate.id, email)
  }
  return index
}

function isEmptyRow(row: CsvPreviewRow | CsvPreviewRowValues): boolean {
  const values = Array.isArray(row) ? row : Object.values(row)
  return !values.some((value) => normalizeOptionalString(value))
}

async function processRow(params: {
  uploadId: string
  row: CsvPreviewRow | CsvPreviewRowValues
  headers?: string[]
  resolvedMapping?: Extract<ResolvedSyncExcelMapping, { ok: true }>
  rowNumber: number
  mapping: SyncExcelDataMapping
  scope: TenantScope
  commandBus: CommandBus
  commandContext: CommandRuntimeContext
  externalIdMappingService: ExternalIdMappingService
  emailDedupeIndex: EmailDedupeIndex
  customFieldDefinitions: Map<string, ImportCustomFieldDefinition>
  em: EntityManager
}): Promise<ImportItem> {
  if (isEmptyRow(params.row)) {
    return {
      externalId: `row:${params.rowNumber}`,
      action: 'skip',
      data: {
        rowNumber: params.rowNumber,
        reason: 'empty_row',
      },
    }
  }

  const payload = buildPersonPayload(params.row, params.mapping, params.scope, {
    headers: params.headers,
    resolvedMapping: params.resolvedMapping,
  })
  const externalId = payload.values.externalId ?? null
  const sourceIdentifier = payload.sourceIdentifier ?? `row:${params.rowNumber}`
  const customFieldResult = coerceCustomFields(payload.customFields, params.customFieldDefinitions)
  if (!customFieldResult.ok) {
    return {
      externalId: externalId ?? sourceIdentifier,
      action: 'failed',
      data: {
        rowNumber: params.rowNumber,
        sourceIdentifier,
        errorMessage: customFieldResult.error,
      },
    }
  }
  const identity = await resolvePersonIdentity({
    matchStrategy: params.mapping.matchStrategy,
    em: params.em,
    externalIdMappingService: params.externalIdMappingService,
    externalId,
    email: payload.values.primaryEmail,
    emailDedupeIndex: params.emailDedupeIndex,
    scope: params.scope,
  })

  if ('errorCode' in identity) {
    return {
      externalId: externalId ?? sourceIdentifier,
      action: 'failed',
      data: { rowNumber: params.rowNumber, sourceIdentifier, ...identity },
    }
  }
  const existingId = identity.id
  if (!existingId && !payload.createInput) {
    return {
      externalId: externalId ?? sourceIdentifier,
      action: 'failed',
      data: {
        rowNumber: params.rowNumber,
        sourceIdentifier,
        errorMessage: 'Import row is missing a usable person name mapping.',
      },
    }
  }

  const rememberPersonIdentity = async (personId: string, alreadyMapped = false): Promise<void> => {
    if (payload.values.primaryEmail) rememberEmail(params.emailDedupeIndex, personId, payload.values.primaryEmail)
    if (externalId && !alreadyMapped) {
      await params.externalIdMappingService.storeExternalIdMapping(
        'sync_excel',
        'customers.person',
        personId,
        externalId,
        params.scope,
      )
    }
  }

  try {
    if (existingId) {
      const updateInput = {
        id: existingId,
        ...payload.updateInput,
        ...(Object.keys(customFieldResult.values).length > 0 ? { customFields: customFieldResult.values } : {}),
      }
      await params.commandBus.execute('customers.people.update', {
        input: updateInput,
        ctx: params.commandContext,
      })

      await rememberPersonIdentity(existingId)

      await upsertPrimaryAddress({
        entityId: existingId,
        addressValues: payload.addressValues,
        scope: params.scope,
        commandBus: params.commandBus,
        commandContext: params.commandContext,
        em: params.em,
      })

      return {
        externalId: externalId ?? sourceIdentifier,
        action: 'update',
        data: {
          localId: existingId,
          rowNumber: params.rowNumber,
          sourceIdentifier,
        },
      }
    }

    const transactionalIdentity = preparePersonIdentity(
      params.externalIdMappingService,
      externalId ?? { uploadId: params.uploadId, rowNumber: params.rowNumber },
      params.scope,
      payload.values.primaryEmail,
    )
    const commandResult = await params.commandBus.execute<
      NonNullable<BuiltPersonPayload['createInput']>,
      { entityId: string; personId: string }
    >('customers.people.create', {
      input: {
        ...payload.createInput!,
        ...(Object.keys(customFieldResult.values).length > 0 ? { customFields: customFieldResult.values } : {}),
      },
      ctx: { ...params.commandContext, beforeTransactionalWrite: transactionalIdentity.beforeTransactionalWrite },
    }).catch((error: unknown) => {
      if (error instanceof ConcurrentPersonCreated) return { result: { entityId: error.personId, personId: null } }
      throw error
    })

    const { entityId, personId } = commandResult.result
    await rememberPersonIdentity(entityId, personId === null || transactionalIdentity.isRecorded(entityId))

    await upsertPrimaryAddress({
      entityId,
      addressValues: payload.addressValues,
      scope: params.scope,
      commandBus: params.commandBus,
      commandContext: params.commandContext,
      em: params.em,
    })

    return {
      externalId: externalId ?? sourceIdentifier,
      action: personId === null ? 'update' : 'create',
      data: {
        localId: entityId,
        ...(personId ? { personId } : {}),
        rowNumber: params.rowNumber,
        sourceIdentifier,
      },
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Import row failed'
    return {
      externalId: externalId ?? sourceIdentifier,
      action: 'failed',
      data: {
        rowNumber: params.rowNumber,
        sourceIdentifier,
        errorMessage,
      },
    }
  }
}

export const syncExcelCustomersAdapter: DataSyncAdapter = requireRunInput({
  providerKey: 'excel',
  runMode: 'provider',
  operationalTelemetry: true,
  direction: 'import',
  supportedEntities: ['customers.person'],

  async getMapping(input): Promise<DataMapping> {
    const container = await createRequestContainer()
    const em = container.resolve('em') as EntityManager
    return loadStoredMapping(em, input.entityType, input.scope)
  },

  async *streamImport(input): AsyncIterable<ImportBatch> {
    if (input.entityType !== 'customers.person') {
      throw new Error(`Unsupported sync_excel entity type: ${input.entityType}`)
    }

    const auth = buildAttachmentAccessAuth({ ...input.scope, userId: input.requestedBy ?? null })
    if (!auth) {
      const { t } = await resolveTranslations()
      throw new Error(t('sync_excel.import.errors.missingSubject', 'Start this CSV import from a signed-in session.'))
    }
    const container = await createRequestContainer()
    const em = container.resolve('em') as EntityManager
    const commandBus = container.resolve('commandBus') as CommandBus
    const externalIdMappingService = container.resolve('externalIdMappingService') as ExternalIdMappingService
    const cursor = parseCursor(input.cursor)
    const upload = await resolveUpload(em, input.runId, cursor, input.scope)

    if (!upload) {
      throw new Error('CSV upload session was not found for this sync run.')
    }

    if (input.runId) {
      upload.syncRunId = input.runId
    }
    upload.status = 'importing'
    await em.flush()

    let completed = false
    let source: OpenedScopedAttachment | undefined
    try {
      const attachmentService = container.resolve<AttachmentService>('attachmentService')
      if (!attachmentService.openScoped) throw new Error('[internal] Attachment service cannot open scoped uploads')
      source = await attachmentService.openScoped(scopedSyncExcelUpload(upload, auth))
      const document = await parseCsvStreamMetadata(source.openStream())
      const resolvedMapping = assertResolvedSyncExcelMapping(document.headers, input.mapping as SyncExcelDataMapping)
      const startOffset = cursor?.uploadId === upload.id ? cursor.offset : 0
      const commandContext = buildCommandContext(container, input.scope)
      const customFieldDefinitions = await loadImportCustomFieldDefinitions(em, input.scope)
      const emailDedupeIndex = await buildEmailDedupeIndex({
        em,
        mapping: input.mapping,
        scope: input.scope,
      })
      let batchIndex = 0

      for await (const batch of parseCsvDocumentBatches(source.openStream(), {
        batchSize: input.batchSize,
        startOffset,
      })) {
        const batchRowValues = batch.rowValues
        const items: ImportItem[] = []

        for (let index = 0; index < batchRowValues.length; index += 1) {
          // Above the yield, so an abandoned page is never yielded and its cursor never committed —
          // the rows applied so far are re-applied on resume, which the replay-safety contract on
          // `streamImport` already requires. Each row goes through the command bus, so a large page
          // is exactly the case where the operator would otherwise wait out the whole batch.
          if (input.signal?.aborted) return
          items.push(await processRow({
            uploadId: upload.id,
            row: batchRowValues[index],
            headers: batch.headers,
            resolvedMapping,
            rowNumber: batch.rowStart + index + 1,
            mapping: input.mapping as SyncExcelDataMapping,
            scope: input.scope,
            commandBus,
            commandContext,
            externalIdMappingService,
            emailDedupeIndex,
            customFieldDefinitions,
            em,
          }))
        }

        yield {
          items,
          cursor: createCursor(upload.id, batch.nextOffset),
          hasMore: batch.nextOffset < document.totalRows,
          totalEstimate: document.totalRows,
          processedCount: batchRowValues.length,
          refreshCoverageEntityTypes: CUSTOMER_IMPORT_COVERAGE_ENTITY_TYPES,
          batchIndex,
          message: `Processed ${batch.nextOffset} of ${document.totalRows} CSV rows`,
        }
        batchIndex += 1
      }

      completed = true
    } finally {
      await source?.release().catch((error: unknown) => {
        getTelemetryRuntime()?.reportError(error, { module: 'sync_excel', code: 'sync_excel.upload_cleanup_failed' })
      })
      await em.nativeUpdate(SyncExcelUpload, {
        id: upload.id,
        organizationId: input.scope.organizationId,
        tenantId: input.scope.tenantId,
        syncRunId: input.runId ?? upload.syncRunId ?? null,
        status: 'importing',
      }, { status: completed ? 'completed' : 'failed', updatedAt: new Date() })
    }
  },
}, async (tx, initialCursor, scope) => {
  const cursor = parseCursor(initialCursor)
  if (!cursor || cursor.offset !== 0) return false
  return await tx.count(SyncExcelUpload, {
    id: cursor.uploadId,
    entityType: 'customers.person',
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  }) > 0
})
