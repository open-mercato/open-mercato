export const QUOTE_DOCUMENT_PRINT_LIGHT_TOKENS: Readonly<Record<string, string>> = {
  '--background': 'oklch(1 0 0)',
  '--foreground': 'oklch(0.145 0 0)',
  '--card': 'oklch(1 0 0)',
  '--card-foreground': 'oklch(0.145 0 0)',
  '--muted': 'oklch(0.97 0 0)',
  '--muted-foreground': 'oklch(0.545 0 0)',
  '--border': 'oklch(0.922 0 0)',
}

const lightTokenDeclarations = Object.entries(QUOTE_DOCUMENT_PRINT_LIGHT_TOKENS)
  .map(([token, value]) => `    ${token}: ${value};`)
  .join('\n')

export const QUOTE_DOCUMENT_PRINT_STYLES = `
[data-quote-print-spacer] { height: 0; padding: 0; border: 0; }
[data-quote-print-only] { display: none; }
@media print {
  @page { margin: 0; }
  body *:not([data-quote-document]):not([data-quote-document] *):not(:has([data-quote-document])) {
    display: none !important;
  }
  html, body, :has([data-quote-document]) {
    display: block !important;
    position: static !important;
    margin: 0 !important;
    padding: 0 !important;
    border: 0 !important;
    box-shadow: none !important;
    width: auto !important;
    max-width: none !important;
    height: auto !important;
    min-height: 0 !important;
    overflow: visible !important;
    background: transparent !important;
  }
  [data-quote-document] {
    color-scheme: light;
${lightTokenDeclarations}
    display: block !important;
    margin: 0 !important;
    padding: 0 14mm !important;
    border: 0 !important;
    box-shadow: none !important;
    max-width: none !important;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  [data-quote-document] > table { width: 100%; border-collapse: collapse; }
  [data-quote-document] thead { display: table-header-group; }
  [data-quote-document] tfoot { display: table-footer-group; }
  [data-quote-print-spacer] { height: 12mm; }
  [data-quote-line], [data-quote-totals], [data-quote-document-header] { break-inside: avoid; page-break-inside: avoid; }
  [data-quote-print-only] { display: block !important; }
}
`
