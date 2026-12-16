import { createHash } from 'node:crypto'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  registerEntityMergeParticipant,
  type EntityMergeParticipantInput,
  type EntityMergeParticipantChoice,
  type EntityMergeParticipantChoiceSelection,
  type EntityMergeParticipantPreflight,
  type EntityMergeParticipantResult,
} from '@open-mercato/shared/lib/entities/merge-participants'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CatalogProductPrice } from '../data/entities'

export const CATALOG_CUSTOMER_MERGE_PARTICIPANT_ID = 'catalog.customer-prices'
const label = 'catalog.customerMerge.prices'
const features = ['catalog.products.view']

type PriceIdentity = Pick<CatalogProductPrice, 'variant' | 'product' | 'offer' | 'priceKind' | 'currencyCode' | 'minQuantity' | 'channelId'>

function relationId(value: { id: string } | string | null | undefined): string | null {
  return typeof value === 'string' ? value : value?.id ?? null
}

export function customerPriceConflictKey(price: PriceIdentity): string {
  const identity = [relationId(price.variant), relationId(price.product), relationId(price.offer), relationId(price.priceKind), price.currencyCode, price.minQuantity, price.channelId ?? null]
  return `${CATALOG_CUSTOMER_MERGE_PARTICIPANT_ID}:${createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`
}

function choiceRow(price: CatalogProductPrice): EntityMergeParticipantChoice['left'][number] {
  return {
    id: price.id,
    updatedAt: price.updatedAt.toISOString(),
    values: {
      variant: typeof price.variant === 'object' ? price.variant?.name ?? price.variant?.sku ?? null : null,
      product: typeof price.product === 'object' ? price.product?.title ?? null : null,
      offer: typeof price.offer === 'object' ? price.offer?.title ?? null : null,
      priceKind: typeof price.priceKind === 'object' ? price.priceKind.title : null,
      variantId: relationId(price.variant), productId: relationId(price.product), offerId: relationId(price.offer),
      priceKindId: relationId(price.priceKind), currencyCode: price.currencyCode, kind: price.kind,
      minQuantity: price.minQuantity, maxQuantity: price.maxQuantity ?? null,
      unitPriceNet: price.unitPriceNet ?? null, unitPriceGross: price.unitPriceGross ?? null,
      taxRate: price.taxRate ?? null, taxAmount: price.taxAmount ?? null,
      channelId: price.channelId ?? null, userId: price.userId ?? null,
      userGroupId: price.userGroupId ?? null, customerGroupId: price.customerGroupId ?? null,
      startsAt: price.startsAt?.toISOString() ?? null, endsAt: price.endsAt?.toISOString() ?? null,
    },
  }
}

export function buildCustomerPriceChoices(prices: CatalogProductPrice[], leftId: string, rightId: string): EntityMergeParticipantChoice[] {
  const groups = new Map<string, EntityMergeParticipantChoice>()
  for (const price of prices) {
    const side = price.customerId === leftId ? 'left' : price.customerId === rightId ? 'right' : null
    if (!side) continue
    const key = customerPriceConflictKey(price)
    let group = groups.get(key)
    if (!group) {
      group = { participantId: CATALOG_CUSTOMER_MERGE_PARTICIPANT_ID, code: 'catalog_price_conflict', label, key, left: [], right: [] }
      groups.set(key, group)
    }
    group[side].push(choiceRow(price))
  }
  return [...groups.values()].filter((group) => group.left.length > 0 && group.right.length > 0).sort((a, b) => a.key.localeCompare(b.key)).map((group) => ({
    ...group, left: group.left.sort((a, b) => a.id.localeCompare(b.id)), right: group.right.sort((a, b) => a.id.localeCompare(b.id)),
  }))
}

function versionsEqual(expected: Array<{ id: string; updatedAt: string }>, actual: Array<{ id: string; updatedAt: string }>): boolean {
  if (expected.length !== actual.length || new Set(expected.map((row) => row.id)).size !== expected.length) return false
  const versions = new Map(actual.map((row) => [row.id, row.updatedAt]))
  return expected.every((row) => versions.get(row.id) === row.updatedAt)
}

export function validateCustomerPriceChoices(choices: EntityMergeParticipantChoice[], selections: Record<string, EntityMergeParticipantChoiceSelection>): 'changed' | 'missing' | null {
  const currentKeys = new Set(choices.map((choice) => choice.key))
  if (Object.keys(selections).some((key) => key.startsWith(`${CATALOG_CUSTOMER_MERGE_PARTICIPANT_ID}:`) && !currentKeys.has(key))) return 'changed'
  for (const choice of choices) {
    const selected = selections[choice.key]
    if (!selected || (selected.side !== 'left' && selected.side !== 'right')) return 'missing'
    if (!versionsEqual(selected.left, choice.left) || !versionsEqual(selected.right, choice.right)) return 'changed'
  }
  return null
}

async function loadPrices(input: EntityMergeParticipantInput): Promise<CatalogProductPrice[]> {
  const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
  return findWithDecryption(input.em, CatalogProductPrice, { ...scope, customerId: { $in: [input.sourceId, input.survivorId] } }, { disableIdentityMap: true, populate: ['variant', 'product', 'offer', 'priceKind'], orderBy: { id: 'asc' } }, scope)
}

function sides(input: EntityMergeParticipantInput): [string, string] {
  const { leftId = input.survivorId, rightId = input.sourceId } = input.decisionContext ?? {}
  if (leftId === rightId || ![input.sourceId, input.survivorId].includes(leftId) || ![input.sourceId, input.survivorId].includes(rightId)) {
    throw new CrudHttpError(400, { error: '[internal] invalid merge comparison sides' })
  }
  return [leftId, rightId]
}

export async function preflightCustomerPrices(input: EntityMergeParticipantInput): Promise<EntityMergeParticipantPreflight> {
  const choices = buildCustomerPriceChoices(await loadPrices(input), ...sides(input))
  const allowed = choices.length === 0 || await input.callerHasFeatures?.(features)
  return {
    blockers: allowed ? [] : [{ participantId: CATALOG_CUSTOMER_MERGE_PARTICIPANT_ID, code: 'catalog_price_access_required', label: 'catalog.customerMerge.accessRequired' }],
    confirmations: [], choices: allowed ? choices : [], notes: [],
  }
}

async function rejectMerge(code: string, status: number): Promise<never> {
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(status, { error: translate(`catalog.customerMerge.${code}`), code })
}

export async function mergeCustomerPrices(input: EntityMergeParticipantInput): Promise<EntityMergeParticipantResult> {
  if (!input.em.isInTransaction()) throw new Error('[internal] catalog customer merge requires a transaction')
  const prices = await loadPrices(input)
  const choices = buildCustomerPriceChoices(prices, ...sides(input))
  if (choices.length && !await input.callerHasFeatures?.(features)) return rejectMerge('merge_blocked', 409)
  const selections = input.decisionContext?.choices ?? {}
  const invalid = validateCustomerPriceChoices(choices, selections)
  if (invalid) return rejectMerge(invalid === 'changed' ? 'merge_prices_changed' : 'merge_choice_required', invalid === 'changed' ? 409 : 422)
  const removed = new Set(choices.flatMap((choice) => choice[selections[choice.key].side === 'left' ? 'right' : 'left'].map((row) => row.id)))
  const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
  const removedIds = [...removed]
  for (let offset = 0; offset < removedIds.length; offset += 500) {
    const batch = removedIds.slice(offset, offset + 500)
    await input.em.execute(`delete from custom_field_values where entity_id = ? and tenant_id = ? and organization_id = ? and record_id in (${batch.map(() => '?').join(', ')})`, ['catalog:catalog_product_price', input.tenantId, input.organizationId, ...batch])
    await input.em.nativeDelete(CatalogProductPrice, { ...scope, customerId: { $in: [input.sourceId, input.survivorId] }, id: { $in: removedIds.slice(offset, offset + 500) } })
  }
  const moved = await input.em.nativeUpdate(CatalogProductPrice, { ...scope, customerId: input.sourceId }, { customerId: input.survivorId, updatedAt: new Date() })
  return { moved, deduplicated: removed.size, affectedRecords: prices.filter((price) => removed.has(price.id) || price.customerId === input.sourceId).map((price) => ({
    entityId: 'catalog:catalog_product_price', recordId: price.id, action: removed.has(price.id) ? 'deleted' : 'updated', cacheAliases: ['catalog.price', 'catalog.products', 'catalog.offers'],
  })) }
}

export function registerCatalogCustomerMergeParticipant(): () => void {
  return registerEntityMergeParticipant({
    id: CATALOG_CUSTOMER_MERGE_PARTICIPANT_ID, entityId: 'customers:customer_entity', previewFeatures: features,
    preview: async (input) => {
      const prices = await loadPrices(input)
      return { participantId: CATALOG_CUSTOMER_MERGE_PARTICIPANT_ID, label,
        sourceCount: prices.filter((price) => price.customerId === input.sourceId).length,
        survivorCount: prices.filter((price) => price.customerId === input.survivorId).length,
        overlapCount: buildCustomerPriceChoices(prices, ...sides(input)).length }
    },
    preflight: preflightCustomerPrices, merge: mergeCustomerPrices,
  })
}
