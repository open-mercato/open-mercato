import type { EntityManager } from '@mikro-orm/postgresql'
import { completeIdempotencyReceiptInTransaction, getIdempotencyBinding, type IdempotentOperation } from './idempotency'

export const MANUAL_JOURNAL_ENTRY_OPERATION: IdempotentOperation = 'ledger.journal_entries.post'
export const MANUAL_JOURNAL_ENTRY_FEATURE = 'ledger.entries.post'
export const MANUAL_JOURNAL_ENTRY_CREATED_STATUS = 201

export type ManualJournalEntryResponse = { journalEntryId: string; sequenceNumber: number }

export function manualJournalEntryResponseBody(result: ManualJournalEntryResponse): ManualJournalEntryResponse {
  return { journalEntryId: result.journalEntryId, sequenceNumber: result.sequenceNumber }
}

export async function completeManualJournalEntryReceipt(
  em: EntityManager,
  request: Request | undefined | null,
  result: ManualJournalEntryResponse,
): Promise<void> {
  if (getIdempotencyBinding(request)?.operation !== MANUAL_JOURNAL_ENTRY_OPERATION) return
  await completeIdempotencyReceiptInTransaction(em, request, {
    status: MANUAL_JOURNAL_ENTRY_CREATED_STATUS,
    body: manualJournalEntryResponseBody(result),
    outcomeRef: result.journalEntryId,
  })
}
