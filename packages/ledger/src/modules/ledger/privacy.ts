import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    fiscal_periods: {
      reason: 'Statutory general-ledger fiscal period definitions and lock states; accounting configuration with no personal data.',
    },
    journal_entries: {
      reason: 'Immutable statutory general-ledger journal entry headers (staff posted_by reference only) retained under statutory accounting and tax record-keeping obligations.',
    },
    journal_entry_lines: {
      reason: 'Immutable statutory general-ledger debit/credit lines (including accounting contractor_snapshot) retained under statutory accounting and tax record-keeping obligations.',
    },
    journal_entry_sequences: {
      reason: 'Statutory general-ledger document numbering sequences; no personal data.',
    },
    ledger_account_groups: {
      reason: 'Chart-of-accounts group classifications by jurisdiction; accounting configuration with no personal data.',
    },
    ledger_account_types: {
      reason: 'Chart-of-accounts type definitions and normal balances; accounting configuration with no personal data.',
    },
    ledger_accounts: {
      reason: 'Chart-of-accounts master definitions; accounting configuration with no personal data.',
    },
    ledger_idempotency_receipts: {
      reason: 'Short-lived HTTP Idempotency-Key deduplication receipts for ledger account creation (request hash and outcome IDs only); no personal data.',
    },
    ledger_scope_states: {
      reason: 'Per-organization ledger reporting activation, idempotency epoch, and base-currency attestation state; accounting configuration with no personal data.',
    },
  },
}

export default privacy
