import { z } from 'zod'

const moneySchema = z.object({ amount: z.string(), currencyCode: z.string() })

export const billingErrorSchema = z.object({ error: z.string(), code: z.string().optional() })

const lineSchema = z.object({
  id: z.string().uuid(),
  lineNumber: z.number(),
  kind: z.string(),
  name: z.string().nullable(),
  sku: z.string().nullable(),
  description: z.string().nullable(),
  quantity: z.string(),
  quantityUnit: z.string().nullable(),
  taxRate: z.string(),
  unitPriceNet: moneySchema,
  unitPriceGross: moneySchema,
  taxAmount: moneySchema,
  totalNet: moneySchema,
  totalGross: moneySchema,
})

const orderSchema = z.object({ id: z.string().uuid(), orderNumber: z.string(), customerName: z.string().nullable() }).nullable()

const periodSchema = z.object({ periodIndex: z.number(), periodStart: z.string(), periodEnd: z.string() }).nullable()

export const invoiceDetailSchema = z.object({
  invoice: z.object({
    id: z.string().uuid(),
    invoiceNumber: z.string(),
    status: z.string().nullable(),
    statusEntryId: z.string().uuid().nullable(),
    issueDate: z.string().nullable(),
    dueDate: z.string().nullable(),
    currencyCode: z.string(),
    organizationId: z.string().uuid(),
    tenantId: z.string().uuid(),
    createdAt: z.string().nullable(),
    updatedAt: z.string().nullable(),
  }),
  lines: z.array(lineSchema),
  creditMemos: z.array(z.object({
    id: z.string().uuid(),
    creditMemoNumber: z.string(),
    issueDate: z.string().nullable(),
    status: z.string().nullable(),
    total: moneySchema,
  })),
  order: orderSchema,
  totals: z.object({
    subtotalNet: moneySchema,
    discount: moneySchema,
    tax: moneySchema,
    grandTotalNet: moneySchema,
    grandTotalGross: moneySchema,
    credited: moneySchema,
    paid: moneySchema,
    outstanding: moneySchema,
  }),
  recurringPeriod: periodSchema,
  protected: z.boolean(),
  canManage: z.boolean(),
  updatedAt: z.string().nullable(),
})

export const creditMemoDetailSchema = z.object({
  creditMemo: z.object({
    id: z.string().uuid(),
    creditMemoNumber: z.string(),
    status: z.string().nullable(),
    statusEntryId: z.string().uuid().nullable(),
    reason: z.string().nullable(),
    issueDate: z.string().nullable(),
    currencyCode: z.string(),
    organizationId: z.string().uuid(),
    tenantId: z.string().uuid(),
    createdAt: z.string().nullable(),
    updatedAt: z.string().nullable(),
  }),
  lines: z.array(lineSchema),
  invoice: z.object({ id: z.string().uuid(), invoiceNumber: z.string() }).nullable(),
  order: orderSchema,
  totals: z.object({
    subtotalNet: moneySchema,
    tax: moneySchema,
    grandTotalNet: moneySchema,
    grandTotalGross: moneySchema,
  }),
  recurringPeriod: periodSchema,
  protected: z.boolean(),
  canManage: z.boolean(),
  updatedAt: z.string().nullable(),
})

export type InvoiceDetail = z.infer<typeof invoiceDetailSchema>
export type CreditMemoDetail = z.infer<typeof creditMemoDetailSchema>
