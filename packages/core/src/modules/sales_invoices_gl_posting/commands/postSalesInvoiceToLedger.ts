import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus, CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { CrudHttpError, isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'
import { withAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { Currency } from '@open-mercato/core/modules/currencies/data/entities'
import type { PostJournalEntryInput } from '@open-mercato/core/modules/ledger/data/validators'
import type { PostJournalEntryResult } from '@open-mercato/core/modules/ledger/commands/postJournalEntry'
import { emitLedgerEvent, type LedgerJournalEntryPostedPayload } from '@open-mercato/core/modules/ledger/events'
import { SalesInvoiceGlPosting, SalesInvoiceLineRevenueAccount } from '../data/entities'
import { postSalesInvoiceToLedgerSchema, type PostSalesInvoiceToLedgerInput } from '../data/validators'
import { assertConfigsEnabled, readSettingsSnapshot } from '../lib/moduleConfig'
import { assertAccountsInScope, type Translate } from '../lib/accounts'
import {
  findInvoice,
  listInvoiceLines,
  resolveSalesEntityIds,
  type SalesInvoiceLineView,
} from '../lib/invoiceReadModel'
import { buildInvoiceJournalLines, invoiceTotalsBalance, isPostableLineKind } from '../lib/postingAmounts'
import { resolvePostingDate } from '../lib/postingDates'
import { postingLockKey } from '../lib/postingLock'

export const POST_SALES_INVOICE_COMMAND_ID = 'sales_invoices_gl_posting.postSalesInvoiceToLedger'
export const POSTING_DOCUMENT_TYPE = 'external_own'
export const POSTING_REFERENCE_TYPE = 'sales:sales_invoice'
export const POSTING_RESOURCE_KIND = 'sales_invoices_gl_posting.posting'

const POSTING_UNIQUE_CONSTRAINT = 'sales_invoice_gl_postings_scope_invoice_unique'

const logger = createLogger('sales_invoices_gl_posting:posting')

export type PostingScope = { tenantId: string; organizationId: string }

export type PostSalesInvoiceResult = {
  salesInvoiceId: string
  journalEntryId: string
  sequenceNumber: number
  contractorId: string | null
  postedAt: string
  operationDate: string
}

type TransactionOutcome = {
  posting: SalesInvoiceGlPosting
  ledgerResult: PostJournalEntryResult
  operationDate: string
  event: LedgerJournalEntryPostedPayload
}

export { postingLockKey }

function reject(status: number, code: string, message: string): CrudHttpError {
  return new CrudHttpError(status, { error: message, code })
}

function resolvePostingScope(ctx: CommandRuntimeContext, translate: Translate): PostingScope {
  const tenantId = ctx.auth?.tenantId ?? null
  if (!tenantId) {
    throw new CrudHttpError(401, { error: translate('sales_invoices_gl_posting.errors.unauthorized', 'Unauthorized') })
  }
  const organizationId = ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null
  if (!organizationId) {
    throw reject(
      422,
      'ORGANIZATION_REQUIRED',
      translate('sales_invoices_gl_posting.errors.organizationRequired', 'Select an organization to manage its sales invoice posting settings.'),
    )
  }
  return { tenantId, organizationId }
}

/**
 * Reads the invoice and its lines through the query engine (`lib/invoiceReadModel`,
 * the same reads the posting screens use), never through the `sales` ORM
 * entities. The read is not part of the posting transaction; the caller holds
 * the invoice posting lock, which the posted-invoice guard also takes.
 */
async function loadInvoice(ctx: CommandRuntimeContext, scope: PostingScope, salesInvoiceId: string, translate: Translate) {
  const queryEngine = ctx.container.resolve('queryEngine') as QueryEngine
  const entityIds = resolveSalesEntityIds(translate)
  const invoice = await findInvoice(queryEngine, entityIds, scope, salesInvoiceId)
  if (!invoice) {
    throw reject(404, 'INVOICE_NOT_FOUND', translate('sales_invoices_gl_posting.errors.invoiceNotFound', 'Sales invoice not found.'))
  }
  const lines = await listInvoiceLines(queryEngine, entityIds, scope, [invoice.id])
  return { invoice, lines }
}

function assertLineAccounts(
  lines: SalesInvoiceLineView[],
  input: PostSalesInvoiceToLedgerInput,
  translate: Translate,
): Map<string, string> {
  const lineIds = new Set(lines.map((line) => line.id))
  const accountByLineId = new Map<string, string>()
  const invalid = () =>
    reject(
      422,
      'INVALID_LINE_ACCOUNTS',
      translate('sales_invoices_gl_posting.errors.invalidLineAccounts', 'Assign exactly one revenue account to every invoice line.'),
    )
  for (const assignment of input.lineAccounts) {
    if (!lineIds.has(assignment.salesInvoiceLineId) || accountByLineId.has(assignment.salesInvoiceLineId)) throw invalid()
    accountByLineId.set(assignment.salesInvoiceLineId, assignment.accountId)
  }
  if (lines.length === 0 || accountByLineId.size !== lineIds.size) throw invalid()
  return accountByLineId
}

async function resolveBaseCurrencyId(em: EntityManager, scope: PostingScope, currencyCode: string, translate: Translate) {
  const currency = await findOneWithDecryption(
    em,
    Currency,
    { code: currencyCode, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
    undefined,
    scope,
  )
  if (!currency) {
    throw reject(
      422,
      'CURRENCY_UNRESOLVED',
      translate('sales_invoices_gl_posting.errors.currencyUnresolved', 'The invoice currency is not configured for this organization.'),
    )
  }
  const base = await findOneWithDecryption(
    em,
    Currency,
    { isBase: true, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
    undefined,
    scope,
  )
  if (!base) {
    throw reject(
      422,
      'BASE_CURRENCY_UNRESOLVED',
      translate('sales_invoices_gl_posting.errors.baseCurrencyUnresolved', 'This organization has no base currency.'),
    )
  }
  if (base.id !== currency.id) {
    throw reject(
      422,
      'EXCHANGE_RATE_MISSING',
      translate(
        'sales_invoices_gl_posting.errors.exchangeRateMissing',
        'Foreign-currency invoices can be posted once sales stores the invoice exchange rate.',
      ),
    )
  }
  return currency.id
}

async function runPosting(
  txEm: EntityManager,
  ctx: CommandRuntimeContext,
  scope: PostingScope,
  input: PostSalesInvoiceToLedgerInput,
  translate: Translate,
): Promise<TransactionOutcome> {
  const settings = await readSettingsSnapshot(txEm, scope)
  if (!settings.postingEnabled) {
    throw reject(
      422,
      'POSTING_DISABLED',
      translate('sales_invoices_gl_posting.errors.postingDisabled', 'Sales invoice posting is not enabled for this organization.'),
    )
  }
  if (!settings.receivableAccountId || !settings.vatOutputAccountId) {
    throw reject(
      422,
      'ACCOUNTS_NOT_CONFIGURED',
      translate(
        'sales_invoices_gl_posting.errors.accountsNotConfigured',
        'Set the receivable and output VAT accounts in the sales invoice posting settings first.',
      ),
    )
  }
  const alreadyPosted = await findOneWithDecryption(
    txEm,
    SalesInvoiceGlPosting,
    { salesInvoiceId: input.salesInvoiceId, tenantId: scope.tenantId, organizationId: scope.organizationId },
    undefined,
    scope,
  )
  if (alreadyPosted) throw alreadyPostedError(translate)

  const { invoice, lines } = await loadInvoice(ctx, scope, input.salesInvoiceId, translate)
  if (!invoice.issueDate) {
    throw reject(
      422,
      'ISSUE_DATE_MISSING',
      translate('sales_invoices_gl_posting.errors.issueDateMissing', 'The invoice has no issue date.'),
    )
  }
  const postingDate = resolvePostingDate(new Date(invoice.issueDate), input.operationDate)
  if (!postingDate.ok) {
    throw reject(
      422,
      'OPERATION_DATE_REQUIRED',
      translate(
        'sales_invoices_gl_posting.errors.operationDateRequired',
        'The invoice issue date has a time of day, so its calendar day is ambiguous. Send operationDate in the format YYYY-MM-DD.',
      ),
    )
  }
  if (!invoiceTotalsBalance(invoice, lines)) {
    throw reject(
      422,
      'INVOICE_TOTALS_MISMATCH',
      translate(
        'sales_invoices_gl_posting.errors.invoiceTotalsMismatch',
        'The invoice gross total differs from the sum of its line net totals and taxes.',
      ),
    )
  }
  if (lines.some((line) => !isPostableLineKind(line.kind))) {
    throw reject(
      422,
      'UNSUPPORTED_LINE_KIND',
      translate(
        'sales_invoices_gl_posting.errors.unsupportedLineKind',
        'Only product, service and shipping lines can be posted.',
      ),
    )
  }
  const accountByLineId = assertLineAccounts(lines, input, translate)
  await assertAccountsInScope(
    txEm,
    scope,
    [settings.receivableAccountId, settings.vatOutputAccountId, ...accountByLineId.values()],
    translate,
  )
  const currencyId = await resolveBaseCurrencyId(txEm, scope, invoice.currencyCode, translate)
  const journal = buildInvoiceJournalLines(invoice, lines, accountByLineId, {
    receivableAccountId: settings.receivableAccountId,
    vatOutputAccountId: settings.vatOutputAccountId,
  })
  if (!journal.ok) {
    throw reject(
      422,
      'UNPOSTABLE_INVOICE_AMOUNTS',
      translate(
        'sales_invoices_gl_posting.errors.unpostableInvoiceAmounts',
        'The invoice amounts cannot be posted as a journal entry.',
      ),
    )
  }
  if (input.contractorId) {
    throw reject(
      422,
      'CONTRACTOR_OUT_OF_SCOPE',
      translate(
        'sales_invoices_gl_posting.errors.contractorOutOfScope',
        'The contractor cannot be verified in this organization.',
      ),
    )
  }

  const ledgerInput: PostJournalEntryInput = {
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    operationDate: postingDate.value.date,
    documentType: POSTING_DOCUMENT_TYPE,
    documentNumber: invoice.invoiceNumber,
    documentDate: postingDate.value.date,
    description: translate('sales_invoices_gl_posting.posting.description', 'Sales invoice {number}', {
      number: invoice.invoiceNumber,
    }),
    type: 'NORMAL',
    currencyId,
    referenceType: POSTING_REFERENCE_TYPE,
    referenceId: invoice.id,
    lines: journal.lines,
  }
  const commandBus = ctx.container.resolve('commandBus') as CommandBus
  const { result: ledgerResult } = await commandBus.execute<PostJournalEntryInput, PostJournalEntryResult>(
    'ledger.postJournalEntry',
    { input: ledgerInput, ctx: { ...ctx, transactionalEm: txEm } },
  )

  const postedAt = new Date()
  const posting = txEm.create(SalesInvoiceGlPosting, {
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    salesInvoiceId: invoice.id,
    journalEntryId: ledgerResult.journalEntryId,
    contractorId: null,
    postedAt,
    createdAt: postedAt,
  })
  for (const line of lines) {
    txEm.create(SalesInvoiceLineRevenueAccount, {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      salesInvoiceLineId: line.id,
      accountId: accountByLineId.get(line.id) as string,
      createdAt: postedAt,
    })
  }
  await txEm.flush()

  return {
    posting,
    ledgerResult,
    operationDate: postingDate.value.day,
    event: {
      journalEntryId: ledgerResult.journalEntryId,
      sequenceNumber: ledgerResult.sequenceNumber,
      type: 'NORMAL',
      operationDate: postingDate.value.day,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      referenceType: POSTING_REFERENCE_TYPE,
      referenceId: invoice.id,
      lines: ledgerResult.lines,
    },
  }
}

function alreadyPostedError(translate: Translate): CrudHttpError {
  return reject(
    409,
    'ALREADY_POSTED',
    translate('sales_invoices_gl_posting.errors.alreadyPosted', 'This sales invoice has already been posted.'),
  )
}

async function publishPostedEvent(event: LedgerJournalEntryPostedPayload): Promise<void> {
  try {
    await emitLedgerEvent('ledger.journal_entry.posted', event, { persistent: true })
  } catch (err) {
    const attributes = {
      journalEntryId: event.journalEntryId,
      tenantId: event.tenantId,
      organizationId: event.organizationId,
    }
    logger.error('Failed to enqueue the posted journal entry event after commit', { err, ...attributes })
    getTelemetryRuntime()?.reportError(err, {
      module: 'sales_invoices_gl_posting',
      code: 'sales_invoices_gl_posting.posted_event_enqueue_failed',
      attributes,
    })
  }
}

/**
 * Posts one sales invoice to the General Ledger. Everything runs in one
 * transaction under the per-invoice advisory lock (`postingLockKey`, also taken
 * by the posted-invoice guard): the settings snapshot, the invoice and its
 * lines (read through the query engine), the validations, the composed
 * `ledger.postJournalEntry` (which receives the transaction through
 * `ctx.transactionalEm`) and the append-only posting rows. A failure anywhere
 * rolls back the journal entry together with the posting rows. The
 * `ledger.journal_entry.posted` event is published only after that commit,
 * because the composed ledger call leaves that to its caller.
 *
 * The command always owns its transaction: it cannot join a caller-supplied
 * `ctx.transactionalEm`, because the per-invoice advisory lock opens its own
 * transaction and the event would otherwise fire before the caller commits.
 * A composed call is refused before any read or write instead of silently
 * running outside the caller's transaction.
 */
const postSalesInvoiceToLedgerCommand: CommandHandler<PostSalesInvoiceToLedgerInput, PostSalesInvoiceResult> = {
  id: POST_SALES_INVOICE_COMMAND_ID,
  isUndoable: false,
  async execute(rawInput, ctx) {
    const input = postSalesInvoiceToLedgerSchema.parse(rawInput ?? {})
    const { translate } = await resolveTranslations()
    const scope = resolvePostingScope(ctx, translate)
    ensureTenantScope(ctx, scope.tenantId)
    ensureOrganizationScope(ctx, scope.organizationId)
    if (ctx.transactionalEm) {
      throw new Error('[internal] sales_invoices_gl_posting.postSalesInvoiceToLedger owns its transaction and cannot run inside a caller transaction')
    }
    assertConfigsEnabled(translate)

    const em = ctx.container.resolve('em') as EntityManager
    let outcome: TransactionOutcome
    try {
      outcome = await withAdvisoryXactLock(em, postingLockKey(input.salesInvoiceId), (txEm) =>
        runPosting(txEm, ctx, scope, input, translate),
      )
    } catch (err) {
      if (isUniqueViolation(err, POSTING_UNIQUE_CONSTRAINT)) throw alreadyPostedError(translate)
      throw err
    }

    await publishPostedEvent(outcome.event)

    return {
      salesInvoiceId: outcome.posting.salesInvoiceId,
      journalEntryId: outcome.posting.journalEntryId,
      sequenceNumber: outcome.ledgerResult.sequenceNumber,
      contractorId: outcome.posting.contractorId ?? null,
      postedAt: outcome.posting.postedAt.toISOString(),
      operationDate: outcome.operationDate,
    }
  },
  buildLog: async ({ input, result, ctx }) => {
    if (!result) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('sales_invoices_gl_posting.audit.post', 'Post sales invoice to the ledger'),
      resourceKind: POSTING_RESOURCE_KIND,
      resourceId: result.salesInvoiceId,
      tenantId: ctx.auth?.tenantId ?? null,
      organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
      payload: {
        journalEntryId: result.journalEntryId,
        sequenceNumber: result.sequenceNumber,
        operationDate: result.operationDate,
        input,
      },
    }
  },
}

registerCommand(postSalesInvoiceToLedgerCommand)

export default postSalesInvoiceToLedgerCommand
