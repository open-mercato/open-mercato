import type { EntityManager } from '@mikro-orm/postgresql'
import type {
  CommandInterceptor,
  CommandInterceptorBeforeResult,
  CommandInterceptorContext,
} from '@open-mercato/shared/lib/commands/command-interceptor'
import { requireId } from '@open-mercato/shared/lib/commands/helpers'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { AdvisoryLockUnavailableError, withAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'
import { decimalsEqual, resolveExactDecimal } from '@open-mercato/shared/lib/decimal'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { SalesInvoiceGlPosting } from '../data/entities'
import {
  GUARDED_AMOUNT_FIELDS,
  findGuardedInvoiceSnapshot,
  type GuardedInvoiceSnapshot,
} from '../lib/guardedInvoiceSnapshot'
import { resolveSalesEntityIds } from '../lib/invoiceReadModel'
import { postingLockKey } from '../lib/postingLock'

export { GUARDED_AMOUNT_FIELDS }

export const POSTED_INVOICE_GUARD_ID = 'sales_invoices_gl_posting.posted-invoice-guard'

type StoredInvoice = GuardedInvoiceSnapshot

type Candidate = Record<string, unknown>

function instant(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  return (value instanceof Date ? value : new Date(String(value))).getTime()
}

function sameInstant(left: unknown, right: unknown): boolean {
  return instant(left) === instant(right)
}

/**
 * Lists the posting-relevant fields a write would really change on a posted
 * invoice. A line replacement (`replaceLines: true`) always counts, because it
 * gives every line a new id and the posting rows point at the old ones. Other
 * fields count only when present and different from the stored value; amounts
 * are compared as exact decimals (`<field>Exact` first).
 */
export function changedPostedInvoiceFields(candidate: Candidate, invoice: StoredInvoice): string[] {
  const changed: string[] = []
  if (candidate.replaceLines === true) changed.push('lines')
  if (candidate.invoiceNumber !== undefined && candidate.invoiceNumber !== invoice.invoiceNumber) changed.push('invoiceNumber')
  if (candidate.currencyCode !== undefined && candidate.currencyCode !== invoice.currencyCode) changed.push('currencyCode')
  if (candidate.issueDate !== undefined && !sameInstant(candidate.issueDate, invoice.issueDate ?? null)) changed.push('issueDate')
  if (candidate.orderId !== undefined && (candidate.orderId ?? null) !== invoice.orderId) changed.push('orderId')
  for (const field of GUARDED_AMOUNT_FIELDS) {
    const exact = candidate[`${field}Exact`]
    const legacy = candidate[field]
    if (exact === undefined && legacy === undefined) continue
    const next = resolveExactDecimal(exact, legacy)
    if (next === null || !decimalsEqual(next, invoice[field])) changed.push(field)
  }
  return changed
}

/**
 * Resolves the invoice id the way the `sales` commands do (`requireId`: `id`,
 * `recordId`, `body.id`, `query.id`), so the guard sees the same invoice the
 * command will write. The CRUD route passes a DELETE as `{ body, query: { id } }`.
 */
export function resolveInvoiceId(...sources: unknown[]): string | null {
  for (const source of sources) {
    if (source === null || source === undefined) continue
    try {
      return requireId(source)
    } catch {
      continue
    }
  }
  return null
}

async function findPosting(em: EntityManager, invoiceId: string, context: CommandInterceptorContext) {
  const tenantId = context.auth?.tenantId ?? null
  return findOneWithDecryption(
    em,
    SalesInvoiceGlPosting,
    tenantId ? { salesInvoiceId: invoiceId, tenantId } : { salesInvoiceId: invoiceId },
    undefined,
    tenantId ? { tenantId } : undefined,
  )
}

async function loadStoredInvoice(
  posting: SalesInvoiceGlPosting,
  context: CommandInterceptorContext,
): Promise<StoredInvoice | null> {
  const { translate } = await resolveTranslations()
  return findGuardedInvoiceSnapshot(
    context.container.resolve('queryEngine') as QueryEngine,
    resolveSalesEntityIds(translate),
    { tenantId: posting.tenantId, organizationId: posting.organizationId },
    posting.salesInvoiceId,
  )
}

async function refusal(fields: string[]): Promise<CommandInterceptorBeforeResult> {
  const { translate } = await resolveTranslations()
  return {
    ok: false,
    status: 409,
    body: {
      error: translate(
        'sales_invoices_gl_posting.errors.invoicePosted',
        'This invoice is posted to the ledger. Correct it with a credit memo instead of changing it.',
      ),
      code: 'INVOICE_POSTED',
      fields,
    },
  }
}

async function invoiceIdRequired(): Promise<CommandInterceptorBeforeResult> {
  const { translate } = await resolveTranslations()
  return {
    ok: false,
    status: 400,
    body: {
      error: translate(
        'sales_invoices_gl_posting.errors.invoiceIdRequired',
        'The invoice this change targets could not be identified, so it was not applied.',
      ),
      code: 'INVOICE_ID_REQUIRED',
    },
  }
}

async function guardBusy(): Promise<CommandInterceptorBeforeResult> {
  const { translate } = await resolveTranslations()
  return {
    ok: false,
    status: 503,
    body: {
      error: translate(
        'sales_invoices_gl_posting.errors.invoiceGuardBusy',
        'This invoice is being posted to the ledger right now. Try the change again in a moment.',
      ),
      code: 'INVOICE_POSTING_IN_PROGRESS',
    },
  }
}

async function checkInvoiceWrite(
  em: EntityManager,
  commandId: string,
  invoiceId: string,
  candidate: Candidate | null,
  context: CommandInterceptorContext,
): Promise<CommandInterceptorBeforeResult | void> {
  const posting = await findPosting(em, invoiceId, context)
  if (!posting) return
  if (commandId !== 'sales.invoices.update') return refusal([])
  const invoice = await loadStoredInvoice(posting, context)
  if (!invoice) return refusal([])
  const changed = changedPostedInvoiceFields(candidate ?? {}, invoice)
  if (changed.length > 0) return refusal(changed)
}

/**
 * Checks a write under the invoice posting lock (`postingLockKey`), so it
 * never runs while a posting of the same invoice is in flight: it sees either
 * no posting, or the committed one. When the lock is not free before the wait
 * deadline, the write is refused with 503 `INVOICE_POSTING_IN_PROGRESS`
 * instead of passing unchecked.
 */
async function guardInvoiceWrite(
  commandId: string,
  invoiceId: string | null,
  candidate: Candidate | null,
  context: CommandInterceptorContext,
): Promise<CommandInterceptorBeforeResult | void> {
  if (!invoiceId) return invoiceIdRequired()
  const em = context.container.resolve('em') as EntityManager
  try {
    return await withAdvisoryXactLock(em, postingLockKey(invoiceId), (txEm) =>
      checkInvoiceWrite(txEm, commandId, invoiceId, candidate, context),
    )
  } catch (err) {
    if (err instanceof AdvisoryLockUnavailableError) return guardBusy()
    throw err
  }
}

type InvoiceUndoPayload = { before?: { invoice?: Candidate & { id?: string } } | null }

/**
 * Refuses writes that would change a posted sales invoice: a line replacement
 * or a change of number, currency, issue date, order or a posting amount, a
 * delete, and the undo of a create or of an update whose restored values
 * differ in those fields. Due date, status, metadata and custom fields stay
 * editable. A write other than a create whose invoice cannot be identified is
 * refused with 400 `INVOICE_ID_REQUIRED` instead of passing unchecked. It
 * declares no `features`: an interceptor with features runs only for callers
 * who hold them, and this block must apply to everyone.
 */
const postedInvoiceGuard: CommandInterceptor = {
  id: POSTED_INVOICE_GUARD_ID,
  targetCommand: 'sales.invoices.*',
  priority: 10,
  async beforeExecute(input, context) {
    if (context.commandId === 'sales.invoices.create') return
    const candidate = input && typeof input === 'object' ? (input as Candidate) : null
    return guardInvoiceWrite(context.commandId, resolveInvoiceId(input), candidate, context)
  },
  async beforeUndo(undoContext, context) {
    const logEntry = undoContext.logEntry as { resourceId?: unknown } | null
    const invoiceId = resolveInvoiceId(logEntry?.resourceId, undoContext.input)
    if (context.commandId !== 'sales.invoices.update') {
      return guardInvoiceWrite('sales.invoices.delete', invoiceId, null, context)
    }
    const payload = extractUndoPayload<InvoiceUndoPayload>(undoContext.logEntry as Parameters<typeof extractUndoPayload>[0])
    const restored = payload?.before?.invoice ?? null
    if (!restored) return guardInvoiceWrite('sales.invoices.delete', invoiceId, null, context)
    return guardInvoiceWrite('sales.invoices.update', invoiceId, restored, context)
  },
}

export const interceptors: CommandInterceptor[] = [postedInvoiceGuard]

export default interceptors
