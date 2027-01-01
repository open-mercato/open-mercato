import type { EntityManager } from '@mikro-orm/postgresql'
import type { z } from 'zod'
import type { CommandExecuteResult, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { compareDecimals } from '@open-mercato/shared/lib/decimal'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { moneyFromColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { serializeMoney } from '@open-mercato/shared/lib/money'
import { CheckoutLinkCartTemplate } from '../data/entities'
import { checkoutLinkCartTemplateLinesSchema, type CheckoutLinkCartTemplateLineInput } from '../data/validators'
import { resolveMoneyColumnsInput, toIsoString, validateDescriptorCurrencies, type CheckoutScope } from './utils'

const CURRENCY_RULE_MESSAGES = new Set([
  'checkout.validation.cartTemplateLines.singleCurrency',
  'checkout.validation.cartTemplateLines.overrideCurrency',
  'checkout.validation.cartTemplateLines.conflictingPrices',
])

export const CART_TEMPLATE_SINGLE_CURRENCY_MESSAGE = 'checkout.validation.cartTemplateLines.singleCurrency'
export const CART_TEMPLATE_OVERRIDE_INVALID_MESSAGE = 'checkout.validation.cartTemplateLines.unitPriceOverrideInvalid'
export const FLAT_RATE_LINE_CURRENCY_MISMATCH_MESSAGE = 'checkout.validation.flatRateShipping.lineCurrencyMismatch'

/** The link flat rate is quoted only in the cart currency, so it must use the lines' currency (422). */
export async function assertFlatRateMatchesLineCurrency(
  flatRateCurrencyCode: string | null | undefined,
  lineCurrencyCode: string | null | undefined,
): Promise<void> {
  if (!flatRateCurrencyCode || !lineCurrencyCode || flatRateCurrencyCode === lineCurrencyCode) return
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(422, {
    error: translate('checkout.validation.failed', 'Validation failed'),
    fieldErrors: { flatRateShipping: FLAT_RATE_LINE_CURRENCY_MISMATCH_MESSAGE },
  })
}

/** A currency rule answers 422 (spec §4.3); any other schema issue answers 400. */
export async function toCartTemplateValidationError(
  error: z.ZodError,
  pathPrefix: Array<string | number> = [],
): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  const fieldErrors: Record<string, string> = {}
  for (const issue of error.issues) {
    const path = [...pathPrefix, ...issue.path].map((part) => String(part)).join('.') || 'cartTemplateLines'
    if (!fieldErrors[path]) fieldErrors[path] = issue.message
  }
  const status = error.issues.every((issue) => CURRENCY_RULE_MESSAGES.has(issue.message)) ? 422 : 400
  return new CrudHttpError(status, { error: translate('checkout.validation.failed', 'Validation failed'), fieldErrors })
}

export async function parseCartTemplateInput<TSchema extends z.ZodType>(
  schema: TSchema,
  input: unknown,
  pathPrefix: Array<string | number> = [],
): Promise<z.infer<TSchema>> {
  const result = schema.safeParse(input)
  if (!result.success) throw await toCartTemplateValidationError(result.error, pathPrefix)
  return result.data
}

export async function loadLiveCartTemplateLines(
  em: EntityManager,
  linkId: string,
  scope: CheckoutScope,
): Promise<CheckoutLinkCartTemplate[]> {
  return findWithDecryption(
    em,
    CheckoutLinkCartTemplate,
    { linkId, organizationId: scope.organizationId, tenantId: scope.tenantId, deletedAt: null },
    { orderBy: { sortOrder: 'ASC', id: 'ASC' } },
    scope,
  )
}

export function serializeCartTemplateLine(row: CheckoutLinkCartTemplate) {
  return {
    id: row.id,
    productId: row.productId ?? null,
    variantId: row.variantId ?? null,
    name: row.name,
    description: row.description ?? null,
    sku: row.sku ?? null,
    quantity: row.quantity,
    unitPriceOverride: row.unitPriceOverride ? serializeMoney(moneyFromColumns(row.unitPriceOverride)) : null,
    currencyCode: row.currencyCode,
    imageUrl: row.imageUrl ?? null,
    isQuantityEditable: row.isQuantityEditable,
    sortOrder: row.sortOrder,
    updatedAt: toIsoString(row.updatedAt),
  }
}

type MoneyContainer = Parameters<typeof resolveMoneyColumnsInput>[0]

type CartTemplateTargetSource = {
  checkoutType?: string | null
  gatewayProviderKey?: string | null
  flatRateShipping?: { currencyCode: string } | null
} | null

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** Splits `cartTemplateLines` off a link request body; `present` is false when the key is absent. */
export function splitCartTemplateLinesBody(body: unknown): {
  linkBody: Record<string, unknown>
  rawLines: unknown
  present: boolean
} {
  if (!isRecord(body)) return { linkBody: {}, rawLines: undefined, present: false }
  const { cartTemplateLines, ...linkBody } = body
  return { linkBody, rawLines: cartTemplateLines, present: Object.prototype.hasOwnProperty.call(body, 'cartTemplateLines') }
}

/** The checkout type and gateway the link has once the link command applied `linkBody`. */
export function resolveCartTemplateTarget(linkBody: Record<string, unknown>, current: CartTemplateTargetSource) {
  const checkoutType = typeof linkBody.checkoutType === 'string'
    ? linkBody.checkoutType
    : current?.checkoutType ?? 'pay_link'
  const gatewayProviderKey = Object.prototype.hasOwnProperty.call(linkBody, 'gatewayProviderKey')
    ? (typeof linkBody.gatewayProviderKey === 'string' ? linkBody.gatewayProviderKey : null)
    : current?.gatewayProviderKey ?? null
  const flatRateCurrencyCode = Object.prototype.hasOwnProperty.call(linkBody, 'flatRateShipping')
    ? (isRecord(linkBody.flatRateShipping) && typeof linkBody.flatRateShipping.currencyCode === 'string'
        ? linkBody.flatRateShipping.currencyCode
        : null)
    : current?.flatRateShipping?.currencyCode ?? null
  return { checkoutType, gatewayProviderKey, flatRateCurrencyCode }
}

/**
 * Validates the whole desired list before anything is written: the line schema, one
 * currency, the override currency and precision, a simple checkout link, ids that name
 * this link's live lines once, and the gateway currency.
 */
export async function prepareLinkCartTemplateLines(params: {
  rawLines: unknown
  target: { checkoutType: string; gatewayProviderKey: string | null; flatRateCurrencyCode?: string | null }
  existingRows: CheckoutLinkCartTemplate[]
  container: MoneyContainer
  scope: CheckoutScope
}): Promise<CheckoutLinkCartTemplateLineInput[]> {
  const lines = await parseCartTemplateInput(checkoutLinkCartTemplateLinesSchema, params.rawLines, ['cartTemplateLines'])
  const { translate } = await resolveTranslations()
  if (lines.length > 0 && params.target.checkoutType !== 'simple_checkout') {
    throw new CrudHttpError(422, {
      error: translate('checkout.validation.failed', 'Validation failed'),
      fieldErrors: { cartTemplateLines: 'checkout.validation.cartTemplateLines.simpleCheckoutOnly' },
    })
  }
  const knownIds = new Set(params.existingRows.map((row) => row.id))
  const seenIds = new Set<string>()
  lines.forEach((line, index) => {
    if (!line.id) return
    if (!knownIds.has(line.id) || seenIds.has(line.id)) {
      throw new CrudHttpError(422, {
        error: translate('checkout.validation.failed', 'Validation failed'),
        fieldErrors: { [`cartTemplateLines.${index}.id`]: 'checkout.validation.cartTemplateLines.unknownLine' },
      })
    }
    seenIds.add(line.id)
  })
  if (lines[0]) {
    validateDescriptorCurrencies(params.target.gatewayProviderKey, [lines[0].currencyCode])
    await assertFlatRateMatchesLineCurrency(params.target.flatRateCurrencyCode, lines[0].currencyCode)
  }
  for (const [index, line] of lines.entries()) {
    await resolveMoneyColumnsInput(params.container, params.scope, line.unitPriceOverride ?? null, {
      field: `cartTemplateLines.${index}.unitPriceOverride`,
      message: CART_TEMPLATE_OVERRIDE_INVALID_MESSAGE,
    })
  }
  return lines
}

function lineDiffers(row: CheckoutLinkCartTemplate, line: CheckoutLinkCartTemplateLineInput): boolean {
  const override = line.unitPriceOverride ?? null
  const stored = row.unitPriceOverride ?? null
  const overrideDiffers = override === null || stored === null
    ? override !== stored
    : override.currencyCode !== stored.currencyCode || compareDecimals(override.amount, stored.amount) !== 0
  return overrideDiffers
    || row.productId !== line.productId
    || (row.variantId ?? null) !== (line.variantId ?? null)
    || row.name !== line.name
    || (row.description ?? null) !== (line.description ?? null)
    || (row.sku ?? null) !== (line.sku ?? null)
    || row.quantity !== line.quantity
    || row.currencyCode !== line.currencyCode
    || (row.imageUrl ?? null) !== (line.imageUrl ?? null)
    || row.isQuantityEditable !== (line.isQuantityEditable ?? false)
}

/**
 * Applies a validated desired list through the `checkout.cartTemplate.*` commands:
 * delete the rows not named, update the changed ones, create the new ones, then
 * reorder to the list order. A change of currency recreates every line, because a
 * line can only take the currency the other live lines use.
 */
export async function syncLinkCartTemplateLines(params: {
  commandBus: CommandBus
  ctx: CommandRuntimeContext
  linkId: string
  lines: CheckoutLinkCartTemplateLineInput[]
  existingRows: CheckoutLinkCartTemplate[]
  onCommand?: (execution: CommandExecuteResult<unknown>, commandId: string) => void
}): Promise<void> {
  const { commandBus, ctx, linkId, lines, existingRows, onCommand } = params
  const execute = async <TResult>(commandId: string, input: Record<string, unknown>) => {
    const execution = await commandBus.execute<Record<string, unknown>, TResult>(commandId, { input, ctx })
    onCommand?.(execution, commandId)
    return execution
  }
  const targetCurrency = lines[0]?.currencyCode
  const switchesCurrency = targetCurrency !== undefined && existingRows.some((row) => row.currencyCode !== targetCurrency)
  const keptRows = new Map(switchesCurrency ? [] : existingRows.map((row) => [row.id, row]))
  const namedIds = new Set(lines.flatMap((line) => (line.id && keptRows.has(line.id) ? [line.id] : [])))
  for (const row of existingRows) {
    if (!namedIds.has(row.id)) await execute('checkout.cartTemplate.delete', { id: row.id })
  }
  const orderedIds: string[] = []
  let needsReorder = false
  for (const [index, line] of lines.entries()) {
    const { id, sortOrder: _sortOrder, ...fields } = line
    const row = id ? keptRows.get(id) : undefined
    if (row) {
      if (lineDiffers(row, line)) await execute('checkout.cartTemplate.update', { ...fields, id: row.id })
      if (row.sortOrder !== index) needsReorder = true
      orderedIds.push(row.id)
      continue
    }
    const { result } = await execute<{ id: string }>('checkout.cartTemplate.create', { ...fields, linkId, sortOrder: index })
    orderedIds.push(result.id)
  }
  if (needsReorder) await execute('checkout.cartTemplate.reorder', { linkId, orderedIds })
}
