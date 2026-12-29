import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { parseDecryptedFieldValue } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { CustomerReferenceReader } from '@open-mercato/core/modules/customers/services/customerReferenceReader'
import type { CustomFieldDef } from '@open-mercato/core/modules/entities/data/entities'
import {
  addressCustomValuesSchema,
  applyAddressCustomValues,
  copyAddressCustomValues,
  filterAddressCustomValues,
  loadAddressCustomFieldDefinitions,
  readAddressCustomValues,
  sealAddressCustomValues,
} from '@open-mercato/core/modules/entities/lib/addressCustomFields'
import { E } from '#generated/entities.ids.generated'
import type { SalesOrder, SalesQuote } from '../data/entities'

type AddressValues = Record<string, unknown>
type Scope = { tenantId: string; organizationId: string }
type Slot = 'billing' | 'shipping'
type PrimaryAddressValues = Partial<Record<Slot, AddressValues>>
type DocumentAddressInput = {
  billingAddressId?: string | null
  shippingAddressId?: string | null
  billingAddressSnapshot?: Record<string, unknown> | null
  shippingAddressSnapshot?: Record<string, unknown> | null
  billingAddressCustomValues?: AddressValues
  shippingAddressCustomValues?: AddressValues
  copyBillingAddressCustomValues?: boolean
  copyShippingAddressCustomValues?: boolean
}

const primaryAddressValuesSchema = z.strictObject({
  billing: addressCustomValuesSchema.optional(),
  shipping: addressCustomValuesSchema.optional(),
})

export function readPrimaryAddressValues(value: unknown): PrimaryAddressValues | null {
  if (value == null) return null
  const parsed = primaryAddressValuesSchema.safeParse(typeof value === 'string' ? parseDecryptedFieldValue(value) : value)
  if (!parsed.success) {
    throw new CrudHttpError(503, { code: 'address_custom_values_unavailable' })
  }
  return parsed.data
}

export function hasPrimaryAddressCustomEdit(input: DocumentAddressInput): boolean {
  return input.billingAddressCustomValues !== undefined ||
    input.shippingAddressCustomValues !== undefined ||
    input.copyBillingAddressCustomValues === true ||
    input.copyShippingAddressCustomValues === true
}

function addressIdChanged(previousId?: string | null, nextId?: string | null): boolean {
  return (previousId?.toLowerCase() ?? null) !== (nextId?.toLowerCase() ?? null)
}

type AddressValueReplay = {
  logEntry: CommandUndoLogEntry
  kind: 'order' | 'quote'
  slot?: Slot
  recordId?: string
  parentId?: string
  current?: AddressValues | null
}

type SavedAddress = Partial<Scope> & {
  id?: string
  documentId?: string
  documentKind?: string
  customerAddressId?: string | null
  billingAddressId?: string | null
  shippingAddressId?: string | null
  addressCustomValues?: unknown
}

export async function readAddressValuesForRedo(replay: AddressValueReplay, scope: Scope, sourceId?: string): Promise<AddressValues | null> {
  type Snapshot = SavedAddress & { order?: SavedAddress; quote?: SavedAddress }
  const snapshots = extractUndoPayload<{ before?: Snapshot; after?: Snapshot }>(replay.logEntry)
  const { slot, kind } = replay
  const after = slot ? snapshots?.after?.[kind] : snapshots?.after
  const before = slot ? snapshots?.before?.[kind] : snapshots?.before
  const values = (saved?: SavedAddress) => slot
    ? readPrimaryAddressValues(saved?.addressCustomValues)?.[slot] ?? null
    : readAddressCustomValues(saved?.addressCustomValues)
  const savedSourceId = slot ? after?.[`${slot}AddressId`] : after?.customerAddressId
  if (!after || after.tenantId !== scope.tenantId || after.organizationId !== scope.organizationId ||
    (sourceId !== undefined && addressIdChanged(savedSourceId, sourceId)) || (replay.recordId && after.id !== replay.recordId) ||
    (!slot && (after.documentId !== replay.parentId || after.documentKind !== kind)) ||
    (replay.recordId && (!before || !isDeepStrictEqual(values(before), replay.current ?? null)))) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(409, { error: translate(kind === 'order' ? 'sales.documents.errors.undoStaleOrder' : 'sales.documents.errors.undoStaleQuote') })
  }
  return values(after)
}

export async function readCopiedAddressValues(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  scope: Scope,
  customerId: string | null | undefined,
  sourceId: string | null | undefined,
  targetDefinitions?: ReadonlyMap<string, CustomFieldDef>,
  replay?: AddressValueReplay,
): Promise<AddressValues | null> {
  const { translate } = await resolveTranslations()
  const missingSource = () => new CrudHttpError(404, {
    error: translate('sales.documents.detail.error', 'Document not found or inaccessible.'),
  })
  if (!customerId || !sourceId) throw missingSource()
  const userId = ctx.auth?.sub
  const rbac = ctx.container.resolve<RbacService>('rbacService', { allowUnregistered: true })
  if (!userId || !rbac || !await rbac.userHasAllFeatures(userId, ['customers.activities.view'], scope)) {
    throw new CrudHttpError(403, { error: translate('api.errors.forbidden', 'Forbidden') })
  }
  const reader = ctx.container.resolve<CustomerReferenceReader>('customerReferenceReader', { allowUnregistered: true })
  if (!reader) throw missingSource()
  const source = await reader.readCustomerAddressCustomValues(
    em,
    scope,
    customerId,
    sourceId,
    { includeCustomValues: !replay },
  )
  if (!source) throw missingSource()
  if (replay) return readAddressValuesForRedo(replay, scope, sourceId)
  return copyAddressCustomValues(em, { ...scope, sourceValues: readAddressCustomValues(source.customValues), targetDefinitions })
}

type PrimaryAddressContext = Scope & {
  kind: 'order' | 'quote'
  customerId?: string | null
  customerChanged?: boolean
  redoLogEntry?: CommandUndoLogEntry
  recordId?: string
  previous?: Pick<SalesOrder | SalesQuote, 'billingAddressId' | 'shippingAddressId' | 'billingAddressSnapshot' | 'shippingAddressSnapshot' | 'addressCustomValues'>
  current: Pick<SalesOrder | SalesQuote, 'billingAddressId' | 'shippingAddressId' | 'billingAddressSnapshot' | 'shippingAddressSnapshot'>
  input: DocumentAddressInput
}

export async function resolvePrimaryAddressValues(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  { kind, customerId, customerChanged, previous, current, input, tenantId, organizationId, redoLogEntry, recordId }: PrimaryAddressContext,
): Promise<AddressValues | string | null | undefined> {
  const slots = [
    {
      name: 'billing' as const, sourceId: input.billingAddressId,
      idChanged: addressIdChanged(previous?.billingAddressId, current.billingAddressId),
      present: Boolean(current.billingAddressSnapshot),
      cleared: input.billingAddressSnapshot === null || (previous?.billingAddressSnapshot != null && current.billingAddressSnapshot == null),
      patch: input.billingAddressCustomValues, copy: input.copyBillingAddressCustomValues === true,
    },
    {
      name: 'shipping' as const, sourceId: input.shippingAddressId,
      idChanged: addressIdChanged(previous?.shippingAddressId, current.shippingAddressId),
      present: Boolean(current.shippingAddressSnapshot),
      cleared: input.shippingAddressSnapshot === null || (previous?.shippingAddressSnapshot != null && current.shippingAddressSnapshot == null),
      patch: input.shippingAddressCustomValues, copy: input.copyShippingAddressCustomValues === true,
    },
  ]
  const hasEdit = hasPrimaryAddressCustomEdit(input)
  if (!hasEdit && ((previous?.addressCustomValues == null && !redoLogEntry) ||
    (!customerChanged && slots.every(({ idChanged, cleared }) => !idChanged && !cleared)))) return undefined

  const scope = { tenantId, organizationId }
  const host = { ...scope, entityId: E.sales.sales_document_address }
  const validateSlot = slots.some(({ copy, patch }) => copy ? !redoLogEntry : patch !== undefined)
  const definitions = validateSlot ? await loadAddressCustomFieldDefinitions(em, host) : undefined
  const existing = readPrimaryAddressValues(previous?.addressCustomValues)
  const next: PrimaryAddressValues = {}
  for (const { name, sourceId, idChanged, present, cleared, patch, copy } of slots) {
    const reset = customerChanged || idChanged || cleared
    const replay = redoLogEntry ? { logEntry: redoLogEntry, kind, slot: name, recordId, current: existing?.[name] } : undefined
    if (replay && recordId && !copy && (patch !== undefined || reset)) await readAddressValuesForRedo(replay, scope)
    const copied = copy ? await readCopiedAddressValues(em, ctx, scope, customerId, sourceId, definitions, replay) : null
    if ((copy || (patch && Object.keys(patch).length)) && !present) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(400, {
        error: translate('entities.customFields.address.invalidValue', 'Enter a valid address field value.'),
      })
    }
    const base = copy ? copied : reset ? null : existing?.[name]
    try {
      const values = copy && replay ? copied : await applyAddressCustomValues(em, { ...host, previous: base, patch: copy ? patch ?? {} : patch, definitions })
      if (values) next[name] = values
    } catch (error) {
      if (!isCrudHttpError(error) || !error.body.fieldErrors) throw error
      const fieldErrors = Object.fromEntries(Object.entries(error.body.fieldErrors).map(([key, message]) => [
        `${name}AddressCustomValues.${key.replace(/^cf[_:]/, '')}`,
        message,
      ]))
      throw new CrudHttpError(error.status, { ...error.body, fieldErrors })
    }
  }
  return sealPrimaryAddressValues(em, ctx, kind, scope, Object.keys(next).length ? next : null)
}

export function sealPrimaryAddressValues(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  kind: 'order' | 'quote',
  scope: Scope,
  values: PrimaryAddressValues | null,
) {
  return sealAddressCustomValues(ctx.container, {
    ...scope,
    entityId: kind === 'order' ? E.sales.sales_order : E.sales.sales_quote,
    column: 'addressCustomValues',
    values,
    em,
  })
}

export function serializePrimaryAddressValues(value: unknown, definitions: ReadonlyMap<string, unknown>): Partial<{
  billingAddressCustomValues: AddressValues
  shippingAddressCustomValues: AddressValues
}> {
  const primary = readPrimaryAddressValues(value)
  const billing = filterAddressCustomValues(primary?.billing, definitions)
  const shipping = filterAddressCustomValues(primary?.shipping, definitions)
  return {
    ...(billing ? { billingAddressCustomValues: billing } : {}),
    ...(shipping ? { shippingAddressCustomValues: shipping } : {}),
  }
}
