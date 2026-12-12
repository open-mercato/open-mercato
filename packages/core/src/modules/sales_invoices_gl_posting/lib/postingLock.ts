/**
 * Advisory lock key of one sales invoice. The posting command holds it for its
 * whole transaction and the posted-invoice guard takes it before it checks a
 * write, so a guard check never runs while a posting of the same invoice is in
 * flight. An invoice id is a UUID, so the key needs no tenant or organization;
 * the guard can take it before it knows the invoice organization.
 */
export function postingLockKey(salesInvoiceId: string): string {
  return `sales_invoices_gl_posting:invoice:${salesInvoiceId}`
}
