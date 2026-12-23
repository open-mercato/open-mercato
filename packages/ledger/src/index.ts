export { metadata } from './modules/ledger/index'
export { metadata as ledgerInvoicesMetadata } from './modules/ledger_invoices/index'
/** @deprecated Use `ledgerInvoicesMetadata`; the module id changed to `ledger_invoices`. earliest-removal=0.13.0 */
export { metadata as salesInvoicesGlPostingMetadata } from './modules/ledger_invoices/index'
export { metadata as ledgerDimensionsMetadata } from './modules/ledger_dimensions/index'
/** @deprecated Use `ledgerDimensionsMetadata`; the module id changed to `ledger_dimensions`. earliest-removal=0.13.0 */
export { metadata as journalEntryLineDimensionsMetadata } from './modules/ledger_dimensions/index'
