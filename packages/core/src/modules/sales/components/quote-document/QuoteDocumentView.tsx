"use client"

import * as React from 'react'
import { Printer } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { useContentSecurityPolicyNonce } from '@open-mercato/ui/theme/ContentSecurityPolicyProvider'
import type { PublicQuoteLine, PublicQuotePayload } from '../../lib/publicQuoteSerializer'
import { QUOTE_DOCUMENT_PRINT_STYLES } from './quoteDocumentPrintStyles'

export type QuoteDocumentSeller = {
  name: string
  logoUrl: string | null
  logoPreserveAspectRatio: boolean
}

export type QuoteDocumentData = Pick<PublicQuotePayload, 'quote' | 'isExpired'> & {
  lines: Array<Pick<
    PublicQuoteLine,
    | 'lineNumber'
    | 'name'
    | 'description'
    | 'quantity'
    | 'quantityUnit'
    | 'normalizedQuantity'
    | 'normalizedUnit'
    | 'currencyCode'
    | 'totalGrossAmount'
  > & {
    unitPriceReference?: {
      referenceUnitCode?: string | null
      referenceUnit?: string | null
      grossPerReference?: string | null
      netPerReference?: string | null
    } | null
  }>
  seller?: QuoteDocumentSeller | null
}

export type QuoteDocumentViewProps = {
  data: QuoteDocumentData
  printNote?: React.ReactNode
  actions?: React.ReactNode
  className?: string
}

function formatDate(value: string | null): string | null {
  if (!value) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toLocaleDateString()
}

function QuoteDocumentLogo({ seller }: { seller: QuoteDocumentSeller }) {
  const [failed, setFailed] = React.useState(false)
  React.useEffect(() => {
    setFailed(false)
  }, [seller.logoUrl])
  if (!seller.logoUrl || failed) return null
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={seller.logoUrl}
      alt={seller.name}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className={cn('h-12', seller.logoPreserveAspectRatio ? 'w-auto max-w-48 object-contain' : 'w-12 rounded-md object-cover')}
    />
  )
}

function QuoteDocumentLine({ line }: { line: QuoteDocumentData['lines'][number] }) {
  const t = useT()
  const reference = line.unitPriceReference
  const referencePrice = reference?.grossPerReference ?? reference?.netPerReference ?? null
  return (
    <div data-quote-line="" className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <p className="font-medium">{line.name ?? t('sales.quotes.public.item')}</p>
        {line.description ? <p className="text-sm text-muted-foreground">{line.description}</p> : null}
        <p className="text-sm text-muted-foreground">
          {t('sales.quotes.public.qty', { quantity: line.quantity })}
          {line.quantityUnit ? ` ${line.quantityUnit}` : ''}
        </p>
        {line.normalizedUnit && (line.normalizedUnit !== line.quantityUnit || line.normalizedQuantity !== line.quantity) ? (
          <p className="text-xs text-muted-foreground">
            {line.normalizedQuantity} {line.normalizedUnit}
          </p>
        ) : null}
        {referencePrice ? (
          <p className="text-xs text-muted-foreground">
            {referencePrice} {line.currencyCode}{' '}
            {t('sales.quotes.public.perReferenceUnit', 'per 1 {{unit}}', {
              unit: reference?.referenceUnitCode ?? reference?.referenceUnit ?? t('sales.quotes.public.defaultUnit', 'unit'),
            })}
          </p>
        ) : null}
      </div>
      <p className="shrink-0 text-right text-sm">
        {line.totalGrossAmount} {line.currencyCode}
      </p>
    </div>
  )
}

function TotalsRow({ label, value, currencyCode, strong }: { label: string; value: string; currencyCode: string; strong?: boolean }) {
  return (
    <div className={cn('flex items-center justify-between', strong ? 'font-medium' : 'text-sm')}>
      <span>{label}</span>
      <span>
        {value} {currencyCode}
      </span>
    </div>
  )
}

export function QuoteDocumentView({ data, printNote, actions, className }: QuoteDocumentViewProps) {
  const t = useT()
  const nonce = useContentSecurityPolicyNonce()
  const { quote, lines, isExpired, seller } = data
  const sellerName = seller?.name?.trim() ?? ''
  const validUntil = formatDate(quote.validUntil)
  const pageTitle = `${t('sales.quotes.public.pageTitle')} ${quote.quoteNumber}`
  const documentTitle = sellerName
    ? t('sales.quotes.public.documentTitle', '{{organization}} – {{number}}', {
        organization: sellerName,
        number: quote.quoteNumber,
      })
    : pageTitle

  React.useEffect(() => {
    if (typeof document === 'undefined') return
    const previousTitle = document.title
    document.title = documentTitle
    return () => {
      document.title = previousTitle
    }
  }, [documentTitle])

  const handleSaveAsPdf = React.useCallback(() => {
    if (typeof window !== 'undefined') window.print()
  }, [])

  return (
    <>
      <style nonce={nonce}>{QUOTE_DOCUMENT_PRINT_STYLES}</style>
      <article data-quote-document="" className={cn('bg-background text-foreground', className)}>
        <table className="w-full border-collapse">
          <thead>
            <tr>
              <td data-quote-print-spacer="" />
            </tr>
          </thead>
          <tfoot>
            <tr>
              <td data-quote-print-spacer="" />
            </tr>
          </tfoot>
          <tbody>
            <tr>
              <td className="space-y-6 p-0 align-top">
                <header data-quote-document-header="" className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                  <div className="flex items-center gap-3">
                    {seller ? <QuoteDocumentLogo seller={seller} /> : null}
                    {sellerName ? <p className="text-lg font-semibold">{sellerName}</p> : null}
                  </div>
                  <div className="space-y-1 sm:text-right">
                    <h1 className="text-2xl font-semibold">{pageTitle}</h1>
                    {sellerName ? (
                      <p className="text-sm text-muted-foreground">
                        {t('sales.quotes.public.preparedBy', 'Prepared by {{organization}}', { organization: sellerName })}
                      </p>
                    ) : null}
                    <p className="text-sm text-muted-foreground">
                      {validUntil
                        ? t('sales.quotes.public.validUntil', { date: validUntil })
                        : t('sales.quotes.public.noValidityDate')}
                    </p>
                  </div>
                </header>

                {isExpired ? (
                  <section className="rounded-lg border p-4">
                    <p className="font-medium">{t('sales.quotes.public.expired')}</p>
                    <p className="text-sm text-muted-foreground">{t('sales.quotes.public.expiredMessage')}</p>
                  </section>
                ) : null}

                <section className="space-y-3 rounded-lg border p-4">
                  <h2 className="font-medium">{t('sales.quotes.public.items')}</h2>
                  <div className="space-y-2">
                    {lines.map((line, index) => (
                      <QuoteDocumentLine key={`${line.lineNumber ?? index}-${line.name ?? ''}`} line={line} />
                    ))}
                  </div>
                </section>

                <section data-quote-totals="" className="space-y-2 rounded-lg border p-4">
                  <h2 className="font-medium">{t('sales.quotes.public.totals')}</h2>
                  <TotalsRow label={t('sales.quotes.public.subtotalGross')} value={quote.subtotalGrossAmount} currencyCode={quote.currencyCode} />
                  <TotalsRow label={t('sales.quotes.public.discount')} value={quote.discountTotalAmount} currencyCode={quote.currencyCode} />
                  <TotalsRow label={t('sales.quotes.public.tax')} value={quote.taxTotalAmount} currencyCode={quote.currencyCode} />
                  <TotalsRow label={t('sales.quotes.public.total')} value={quote.grandTotalGrossAmount} currencyCode={quote.currencyCode} strong />
                </section>

                {printNote ? (
                  <p data-quote-print-only="" className="text-sm text-muted-foreground">
                    {printNote}
                  </p>
                ) : null}
              </td>
            </tr>
          </tbody>
        </table>
      </article>
      <div data-quote-document-actions="" className="flex flex-wrap items-start gap-2">
        <Button type="button" variant="outline" onClick={handleSaveAsPdf}>
          <Printer className="size-4" aria-hidden />
          {t('sales.quotes.public.saveAsPdf', 'Save as PDF')}
        </Button>
        {actions}
      </div>
    </>
  )
}

export default QuoteDocumentView
