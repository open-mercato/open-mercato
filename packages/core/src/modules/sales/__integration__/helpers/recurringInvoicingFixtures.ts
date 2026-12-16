import { execFile, execFileSync } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { expect, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'

const execFileAsync = promisify(execFile)
const appDir = path.resolve(process.cwd(), 'apps/mercato')

export type JsonRecord = Record<string, unknown>

export type InvoicingRunResult = {
  issued: number
  skipped: number
  completed: number
  cancelled: number
  reemitted: number
  failed: number
  limitReached: boolean
}

export async function readJson(response: APIResponse): Promise<JsonRecord> {
  const raw = await response.text()
  if (!raw) return {}
  try {
    return JSON.parse(raw) as JsonRecord
  } catch {
    return {}
  }
}

function formatIsoDate(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

export function isoDayFromToday(offsetDays: number): string {
  const date = new Date()
  date.setDate(date.getDate() + offsetDays)
  return formatIsoDate(date)
}

/**
 * A monthly start date `monthsAgo` months before today, on a day no later than today's day of
 * month (capped at the 28th), so exactly `monthsAgo + 1` anniversaries have arrived.
 */
export function monthlyStartMonthsAgo(monthsAgo: number, dayOffset = 0): string {
  const today = new Date()
  const day = Math.max(1, Math.min(today.getDate(), 28) - dayOffset)
  return formatIsoDate(new Date(today.getFullYear(), today.getMonth() - monthsAgo, day))
}

export function addMonthsIso(iso: string, months: number): string {
  const [year, month, day] = iso.split('-').map(Number)
  return formatIsoDate(new Date(year, month - 1 + months, day))
}

export function addDaysIso(iso: string, days: number): string {
  const [year, month, day] = iso.split('-').map(Number)
  return formatIsoDate(new Date(year, month - 1, day + days))
}

export async function createRecurringOrder(
  request: APIRequestContext,
  token: string,
  input: {
    startsOn: string
    periodCount?: number | null
    label: string
    unitPriceNet?: number
    adjustments?: JsonRecord[]
  },
): Promise<string> {
  const unitPriceNet = input.unitPriceNet ?? 100
  const response = await apiRequest(request, 'POST', '/api/sales/orders', {
    token,
    data: {
      currencyCode: 'USD',
      lines: [{
        currencyCode: 'USD',
        name: `QA ${input.label} rent`,
        quantity: 1,
        unitPriceNet,
        unitPriceGross: Math.round(unitPriceNet * 123) / 100,
        taxRate: 23,
      }],
      ...(input.adjustments ? { adjustments: input.adjustments } : {}),
      recurrence: { frequency: 'monthly', startsOn: input.startsOn, periodCount: input.periodCount ?? null },
    },
  })
  expect(response.status(), `POST /api/sales/orders should be 201: ${await response.text()}`).toBe(201)
  return (await readJson(response)).id as string
}

function parseRunOutput(output: string): InvoicingRunResult {
  const line = output.split('\n').map((entry) => entry.trim()).find((entry) => entry.startsWith('{') && entry.includes('"run-recurring-invoicing"'))
  expect(line, `run-recurring-invoicing output: ${output}`).toBeTruthy()
  return JSON.parse(line as string) as InvoicingRunResult
}

function invoicingArgs(orderId: string, limit?: number): string[] {
  return ['mercato', 'sales', 'run-recurring-invoicing', '--order', orderId, ...(limit ? ['--limit', String(limit)] : [])]
}

/** Runs the invoicing sweep for one order only, so parallel tests never invoice each other's orders. */
export function runRecurringInvoicing(orderId: string, limit?: number): InvoicingRunResult {
  const output = execFileSync('yarn', invoicingArgs(orderId, limit), {
    cwd: appDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 180_000,
  })
  return parseRunOutput(output)
}

export async function runRecurringInvoicingAsync(orderId: string): Promise<InvoicingRunResult> {
  const { stdout } = await execFileAsync('yarn', invoicingArgs(orderId), { cwd: appDir, encoding: 'utf8', timeout: 180_000 })
  return parseRunOutput(stdout)
}

export async function readRecurrence(request: APIRequestContext, token: string, orderId: string): Promise<JsonRecord> {
  const response = await apiRequest(request, 'GET', `/api/sales/orders/${orderId}/recurrence`, { token })
  expect(response.status(), 'GET recurrence should be 200').toBe(200)
  return readJson(response)
}

export async function readOrder(request: APIRequestContext, token: string, orderId: string): Promise<JsonRecord> {
  const response = await apiRequest(request, 'GET', `/api/sales/orders?id=${encodeURIComponent(orderId)}`, { token })
  expect(response.status()).toBe(200)
  const items = ((await readJson(response)).items ?? []) as JsonRecord[]
  return items[0] ?? {}
}

export type InvoiceRow = {
  id: string
  invoice_number: string
  grand_total_gross_amount: string
  outstanding_amount: string
  paid_total_amount: string
  issue_date: string
  metadata: JsonRecord | null
  deleted_at: string | null
}

export async function readOrderInvoices(orderId: string): Promise<InvoiceRow[]> {
  return withClient(async (client) => {
    const result = await client.query<InvoiceRow>(
      `select id, invoice_number, grand_total_gross_amount::text, outstanding_amount::text, paid_total_amount::text,
              to_char(issue_date, 'YYYY-MM-DD') as issue_date, metadata, deleted_at
         from sales_invoices where order_id = $1 order by issue_date asc, invoice_number asc`,
      [orderId],
    )
    return result.rows
  })
}

export type LedgerRow = {
  period_index: number
  invoice_id: string | null
  credit_memo_id: string | null
  billed_factor: string
  credited_factor: string | null
  events_emitted_at: string | null
}

export async function readLedger(orderId: string): Promise<LedgerRow[]> {
  return withClient(async (client) => {
    const result = await client.query<LedgerRow>(
      `select period_index, invoice_id, credit_memo_id, billed_factor::text, credited_factor::text, events_emitted_at
         from sales_recurring_periods where order_id = $1 order by period_index`,
      [orderId],
    )
    return result.rows
  })
}

/**
 * Removes a recurring order and everything its recurrence issued. Generated documents refuse
 * deletion through the API by design, so the fixture removes them and the ledger directly, then
 * deletes the order through the API (which handles its remaining children).
 */
export async function deleteRecurringOrderGraph(request: APIRequestContext, token: string, orderId: string | null): Promise<void> {
  if (!orderId) return
  await withClient(async (client) => {
    await client.query('begin')
    try {
      await client.query('delete from sales_recurring_periods where order_id = $1', [orderId])
      await client.query('delete from sales_credit_memo_lines where credit_memo_id in (select id from sales_credit_memos where order_id = $1)', [orderId])
      await client.query('delete from sales_credit_memos where order_id = $1', [orderId])
      await client.query('delete from sales_payment_allocations where order_id = $1 or invoice_id in (select id from sales_invoices where order_id = $1)', [orderId])
      await client.query('delete from sales_invoice_lines where invoice_id in (select id from sales_invoices where order_id = $1)', [orderId])
      await client.query('delete from sales_invoices where order_id = $1', [orderId])
      await client.query('delete from sales_payment_operation_keys where order_id = $1', [orderId])
      await client.query('delete from sales_payments where order_id = $1', [orderId])
      await client.query('commit')
    } catch (err) {
      await client.query('rollback')
      throw err
    }
  })
  await apiRequest(request, 'DELETE', `/api/sales/orders?id=${encodeURIComponent(orderId)}`, { token }).catch(() => undefined)
}

export function decimal(value: unknown): number {
  return Math.round(Number(value) * 10_000) / 10_000
}
