import { z } from 'zod'
import { compareDecimals } from '@open-mercato/shared/lib/decimal'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'

export const dealLineResource = 'customers/deal-line-items'

const amountSchema = z.object({ amount: z.string(), currencyCode: z.string() })
const lineSchema = z.object({
  id: z.string().uuid(),
  name: z.string().nullish(),
  sku: z.string().nullish(),
  quantity: z.string().nullish(),
  unitPrice: amountSchema.nullish(),
  discountType: z.enum(['none', 'percent', 'fixed']).nullish(),
  discountPercent: z.string().nullish(),
  discountAmount: amountSchema.nullish(),
  lineTotal: amountSchema.nullish(),
  updatedAt: z.string().nullish(),
})

export const dealLinePageSchema = z.object({
  items: z.array(lineSchema),
  total: z.number().int().nonnegative(),
  totalIsCapped: z.boolean().optional(),
  dealUpdatedAt: z.string(),
})

export type DealLine = z.infer<typeof lineSchema>
export type EditableDealLine = DealLine & {
  name: string
  quantity: string
  unitPrice: z.infer<typeof amountSchema>
  updatedAt: string
}

export function canEditDealLine(line: DealLine): line is EditableDealLine {
  return Boolean(line.name && line.quantity && line.unitPrice && line.updatedAt)
}

const parentSchema = z.object({
  updatedAt: z.string(),
  valueCurrency: z.string().nullable(),
  valueAmount: z.string().nullable(),
  valueMode: z.enum(['manual', 'line_items']).optional(),
  calculatedValue: amountSchema.nullish(),
})

export type DealLineParent = z.infer<typeof parentSchema>
export type DealWithLines = DealLineParent & { id: string }

export async function readDealLineParent(dealId: string): Promise<DealLineParent> {
  const result = await readApiResultOrThrow<unknown>(
    `/api/customers/deals/${encodeURIComponent(dealId)}?view=lite`,
    { cache: 'no-store' },
  )
  return z.object({ deal: parentSchema }).parse(result).deal
}

export async function readDealLineVersion(lineId: string): Promise<string | null> {
  const query = new URLSearchParams({ id: lineId })
  const result = await readApiResultOrThrow<unknown>(`/api/${dealLineResource}?${query}`, { cache: 'no-store' })
  return dealLinePageSchema.parse(result).items[0]?.updatedAt ?? null
}

type DealValueFields = Pick<DealLineParent, 'valueMode' | 'calculatedValue'> & { valueAmount?: string | null }

export function dealValueSource({ valueMode, valueAmount, calculatedValue }: DealValueFields): 'calculated' | 'override' | null {
  if (valueMode === 'line_items') return 'calculated'
  if (!calculatedValue) return null
  return valueAmount && compareDecimals(valueAmount, calculatedValue.amount) === 0 ? null : 'override'
}
