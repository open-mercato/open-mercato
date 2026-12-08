import { z } from 'zod'
import { hashForLookup } from '@open-mercato/shared/lib/encryption/aes'
import { parseDecryptedFieldValue } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { SalesQuote } from '../data/entities'

export function normalizeQuoteRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  if (typeof value !== 'string') return null
  const parsed = parseDecryptedFieldValue(value)
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : null
}

function trimmedString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length ? trimmed : null
}

/**
 * The primary recipient of a quote email: the document's own "Send to" address (#8459),
 * then the snapshot contact, then the customer's primary e-mail.
 */
export function resolveQuoteEmail(quote: Pick<SalesQuote, 'customerSnapshot' | 'metadata'>): string | null {
  const snapshot = normalizeQuoteRecord(quote.customerSnapshot)
  const metadata = normalizeQuoteRecord(quote.metadata)
  const contact = normalizeQuoteRecord(snapshot?.contact)
  const customer = normalizeQuoteRecord(snapshot?.customer)
  const candidate =
    trimmedString(metadata?.customerEmail) ??
    trimmedString(contact?.email) ??
    trimmedString(customer?.primaryEmail)
  if (!candidate) return null
  const parsed = z.string().email().safeParse(candidate)
  return parsed.success ? parsed.data : null
}

export function hashQuoteRecipientEmail(email: string): string {
  return hashForLookup(email)
}
