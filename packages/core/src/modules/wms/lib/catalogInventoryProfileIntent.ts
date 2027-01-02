import { z } from 'zod'

const inventoryStrategySchema = z.enum(['fifo', 'lifo', 'fefo'])

export const catalogInventoryProfileIntentSchema = z.object({
  // Identifies which host CrudForm (product vs. variant) computed this intent.
  // CrudForm scopes `onBeforeSave` request headers around the whole `onSubmit`
  // callback, not around a single HTTP call, so a page whose submit handler
  // creates secondary records (e.g. the product-create wizard implicitly
  // creating its default variant) can leak this header onto those unrelated
  // requests. Each interceptor only acts when this matches its own target
  // entity, so a leaked intent is ignored rather than creating a profile the
  // user never asked for on that other entity.
  sourceEntityId: z.string(),
  manageInventory: z.boolean(),
  defaultUom: z.string().trim().max(32, 'wms.widgets.catalog.inventoryProfile.errors.defaultUomTooLong').nullable().optional(),
  defaultStrategy: inventoryStrategySchema.optional(),
  trackLot: z.boolean().optional(),
  trackSerial: z.boolean().optional(),
  trackExpiration: z.boolean().optional(),
  reorderPoint: z.coerce.number().finite().min(0, 'wms.widgets.catalog.inventoryProfile.errors.nonNegative').nullable().optional(),
  safetyStock: z.coerce.number().finite().min(0, 'wms.widgets.catalog.inventoryProfile.errors.nonNegative').nullable().optional(),
}).superRefine((payload, ctx) => {
  if (!payload.manageInventory) return

  if (!payload.defaultUom || payload.defaultUom.trim().length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['defaultUom'],
      message: 'wms.widgets.catalog.inventoryProfile.errors.defaultUomRequired',
    })
  }

  if (!payload.defaultStrategy) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['defaultStrategy'],
      message: 'wms.widgets.catalog.inventoryProfile.errors.strategyRequired',
    })
  }

  if (payload.trackExpiration && payload.defaultStrategy !== 'fefo') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['defaultStrategy'],
      message: 'wms.widgets.catalog.inventoryProfile.errors.fefoRequired',
    })
  }
})

export type CatalogInventoryProfileIntent = z.infer<
  typeof catalogInventoryProfileIntentSchema
>

export const WMS_CATALOG_PROFILE_HEADER =
  'x-open-mercato-wms-catalog-profile'

export function encodeCatalogInventoryProfileIntent(
  intent: CatalogInventoryProfileIntent,
): string {
  return encodeURIComponent(JSON.stringify(intent))
}

export function decodeCatalogInventoryProfileIntent(
  rawHeader: string | null | undefined,
): CatalogInventoryProfileIntent | null {
  if (typeof rawHeader !== 'string' || rawHeader.trim().length === 0) {
    return null
  }

  const decoded = decodeURIComponent(rawHeader)
  const parsed = JSON.parse(decoded) as unknown
  return catalogInventoryProfileIntentSchema.parse(parsed)
}

const INTENT_ERROR_KEY_PREFIX = 'wms.widgets.catalog.inventoryProfile.errors.'
const INVALID_INTENT_ERROR_KEY = `${INTENT_ERROR_KEY_PREFIX}invalidIntent`

export type CatalogInventoryProfileIntentDecodeResult =
  | { ok: true; intent: CatalogInventoryProfileIntent | null }
  | { ok: false; messageKey: string }

export function tryDecodeCatalogInventoryProfileIntent(
  rawHeader: string | null | undefined,
): CatalogInventoryProfileIntentDecodeResult {
  if (typeof rawHeader !== 'string' || rawHeader.trim().length === 0) {
    return { ok: true, intent: null }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(decodeURIComponent(rawHeader))
  } catch {
    return { ok: false, messageKey: INVALID_INTENT_ERROR_KEY }
  }

  const result = catalogInventoryProfileIntentSchema.safeParse(parsed)
  if (result.success) return { ok: true, intent: result.data }

  const messages = result.error.issues.map((issue) => issue.message)
  const onlyRuleMessages = messages.every((message) => message.startsWith(INTENT_ERROR_KEY_PREFIX))
  return { ok: false, messageKey: onlyRuleMessages && messages[0] ? messages[0] : INVALID_INTENT_ERROR_KEY }
}
