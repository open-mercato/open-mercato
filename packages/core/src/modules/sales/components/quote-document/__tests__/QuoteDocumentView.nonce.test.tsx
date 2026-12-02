/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { render } from '@testing-library/react'
import { ContentSecurityPolicyProvider } from '@open-mercato/ui/theme/ContentSecurityPolicyProvider'
import { QuoteDocumentView, type QuoteDocumentData } from '../QuoteDocumentView'
import { QUOTE_DOCUMENT_PRINT_STYLES } from '../quoteDocumentPrintStyles'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string | Record<string, unknown>, params?: Record<string, unknown>) =>
    (typeof fallback === 'string' ? fallback : key).replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
      String(params?.[name] ?? ''),
    ),
}))

const documentData: QuoteDocumentData = {
  quote: {
    quoteNumber: 'SQ-1001',
    currencyCode: 'EUR',
    validFrom: null,
    validUntil: null,
    status: 'sent',
    subtotalNetAmount: '100.00',
    subtotalGrossAmount: '123.00',
    discountTotalAmount: '0.00',
    taxTotalAmount: '23.00',
    grandTotalNetAmount: '100.00',
    grandTotalGrossAmount: '123.00',
  },
  lines: [],
  isExpired: false,
  seller: null,
}

function findPrintStyleElement(container: HTMLElement): HTMLStyleElement | undefined {
  return Array.from(container.querySelectorAll('style')).find(
    (element) => element.textContent === QUOTE_DOCUMENT_PRINT_STYLES,
  )
}

afterEach(() => {
  delete (globalThis as typeof globalThis & { __webpack_nonce__?: string }).__webpack_nonce__
})

describe('QuoteDocumentView CSP nonce', () => {
  it('tags the print stylesheet with the nonce supplied by the CSP provider', () => {
    const { container } = render(
      <ContentSecurityPolicyProvider nonce="documentNonce">
        <QuoteDocumentView data={documentData} />
      </ContentSecurityPolicyProvider>,
    )
    expect(findPrintStyleElement(container)).toHaveAttribute('nonce', 'documentNonce')
  })

  it('renders the print stylesheet without a nonce attribute when no provider nonce exists', () => {
    const { container } = render(<QuoteDocumentView data={documentData} />)
    const styleElement = findPrintStyleElement(container)
    expect(styleElement).toBeDefined()
    expect(styleElement).not.toHaveAttribute('nonce')
  })
})

describe('QuoteDocumentView seller block', () => {
  it('renders no seller name and no prepared-by line when the seller name is empty', () => {
    const { container, queryByText } = render(
      <QuoteDocumentView data={{ ...documentData, seller: { name: '', logoUrl: null, logoPreserveAspectRatio: false } }} />,
    )
    expect(queryByText(/Prepared by/)).toBeNull()
    expect(container.querySelector('header p.text-lg')).toBeNull()
  })
})

describe('QuoteDocumentView document title', () => {
  it('sets the translated seller and quote number title and restores the previous one on unmount', () => {
    document.title = 'Previous title'
    const { unmount } = render(
      <QuoteDocumentView data={{ ...documentData, seller: { name: 'Acme Sales', logoUrl: null, logoPreserveAspectRatio: false } }} />,
    )
    expect(document.title).toBe('Acme Sales – SQ-1001')
    unmount()
    expect(document.title).toBe('Previous title')
  })

  it('falls back to the page title without a seller name', () => {
    render(<QuoteDocumentView data={documentData} />)
    expect(document.title).toBe('sales.quotes.public.pageTitle SQ-1001')
  })
})
