import type { EntityManager } from '@mikro-orm/postgresql'
import type { z } from 'zod'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { moneyFromColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { serializeMoney } from '@open-mercato/shared/lib/money'
import { CheckoutLinkCartTemplate } from '../data/entities'
import { toIsoString, type CheckoutScope } from './utils'

const CURRENCY_RULE_MESSAGES = new Set([
  'checkout.validation.cartTemplateLines.singleCurrency',
  'checkout.validation.cartTemplateLines.overrideCurrency',
])

export const CART_TEMPLATE_SINGLE_CURRENCY_MESSAGE = 'checkout.validation.cartTemplateLines.singleCurrency'
export const CART_TEMPLATE_OVERRIDE_INVALID_MESSAGE = 'checkout.validation.cartTemplateLines.unitPriceOverrideInvalid'

/** A currency rule answers 422 (spec §4.3); any other schema issue answers 400. */
export function toCartTemplateValidationError(
  error: z.ZodError,
  pathPrefix: Array<string | number> = [],
): CrudHttpError {
  const fieldErrors: Record<string, string> = {}
  for (const issue of error.issues) {
    const path = [...pathPrefix, ...issue.path].map((part) => String(part)).join('.') || 'cartTemplateLines'
    if (!fieldErrors[path]) fieldErrors[path] = issue.message
  }
  const status = error.issues.every((issue) => CURRENCY_RULE_MESSAGES.has(issue.message)) ? 422 : 400
  return new CrudHttpError(status, { error: 'Validation failed', fieldErrors })
}

export function parseCartTemplateInput<TSchema extends z.ZodType>(
  schema: TSchema,
  input: unknown,
  pathPrefix: Array<string | number> = [],
): z.infer<TSchema> {
  const result = schema.safeParse(input)
  if (!result.success) throw toCartTemplateValidationError(result.error, pathPrefix)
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
