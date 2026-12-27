import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { dealLineCreateSchema } from '../../data/validators'

const formSchema = dealLineCreateSchema.pick({
  name: true, sku: true, quantity: true, unitPrice: true, discountType: true, discountPercent: true, discountAmount: true,
})

const errorKeys: Record<string, string> = {
  name: 'customers.deals.lineItems.errors.name',
  sku: 'customers.deals.lineItems.errors.sku',
  quantity: 'customers.deals.lineItems.errors.quantity',
  unitPrice: 'customers.deals.lineItems.errors.amount',
  discountPercent: 'customers.deals.lineItems.errors.discountPercent',
  discountAmount: 'customers.deals.lineItems.errors.amount',
}

export function readDealLineValues(values: Record<string, unknown>, currencyCode: string, t: TranslateFn) {
  const { name, sku, quantity, unitPrice, discountType, discountPercent, discountAmount } = values
  const parsed = formSchema.safeParse({
    name,
    sku: sku ?? null,
    quantity,
    unitPrice: { amount: unitPrice, currencyCode },
    discountType,
    discountPercent: discountType === 'percent' ? discountPercent : null,
    discountAmount: discountType === 'fixed' ? { amount: discountAmount, currencyCode } : null,
  })
  if (parsed.success) return parsed.data
  const errors = Object.fromEntries(parsed.error.issues.map(({ path }) => {
    const field = String(path[0])
    return [field, t(errorKeys[field] ?? 'customers.deals.lineItems.saveError')]
  }))
  throw createCrudFormError(Object.values(errors)[0], errors)
}
