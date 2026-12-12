import { z } from 'zod'
import { isCalendarDate } from '../lib/postingDates'

export const lineRevenueAccountInputSchema = z.object({
  salesInvoiceLineId: z.uuid(),
  accountId: z.uuid(),
})

/**
 * Input shape of `postSalesInvoiceToLedger`. Only the shape is checked here:
 * an empty or duplicated assignment list, a line outside the invoice and an
 * account outside the posting's organization are business rejections the
 * command answers with 422 (`INVALID_LINE_ACCOUNTS`, `ACCOUNT_OUT_OF_SCOPE`),
 * because they need the invoice and the organization's chart to decide.
 * `operationDate` is an optional calendar day (`YYYY-MM-DD`) that becomes both
 * the operation date and the document date of the entry; it is required by the
 * command when the invoice issue date is not exactly midnight UTC.
 */
export const postSalesInvoiceToLedgerSchema = z.object({
  salesInvoiceId: z.uuid(),
  lineAccounts: z.array(lineRevenueAccountInputSchema),
  contractorId: z.uuid().optional(),
  operationDate: z
    .string()
    .refine(isCalendarDate, {
      message: 'operationDate must be a calendar date in YYYY-MM-DD format.',
      params: {
        i18nKey: 'sales_invoices_gl_posting.errors.operationDateInvalid',
        i18nFallback: 'operationDate must be a calendar date in YYYY-MM-DD format.',
      },
    })
    .optional(),
})

/**
 * Body of `POST /api/sales_invoices_gl_posting/postings/:salesInvoiceId/post`.
 * The invoice id comes from the path; tenant and organization from the session.
 */
export const postInvoiceBodySchema = postSalesInvoiceToLedgerSchema.omit({ salesInvoiceId: true })

/**
 * Body of `PUT /api/sales_invoices_gl_posting/settings`. Both required accounts
 * must be sent, so `postingEnabled` cannot be turned on without them. `updatedAt`
 * is the version the client read; `null` is accepted only before the first save.
 */
export const settingsUpdateSchema = z.object({
  receivableAccountId: z.uuid(),
  vatOutputAccountId: z.uuid(),
  roundingAccountId: z.uuid().nullable(),
  postingEnabled: z.boolean(),
  updatedAt: z.string().min(1).nullable(),
})

export type LineRevenueAccountInput = z.infer<typeof lineRevenueAccountInputSchema>
export type PostSalesInvoiceToLedgerInput = z.infer<typeof postSalesInvoiceToLedgerSchema>
export type SettingsUpdateInput = z.infer<typeof settingsUpdateSchema>
export type PostInvoiceBody = z.infer<typeof postInvoiceBodySchema>
