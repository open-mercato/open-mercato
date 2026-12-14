import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    currencies: {
      reason: 'Currency definitions, ISO codes, symbols, and formatting configuration; no personal data.',
    },
    currency_fetch_configs: {
      reason: 'Exchange-rate provider sync configuration and operational sync status metadata; no personal data.',
    },
    exchange_rates: {
      reason: 'Historical and active currency exchange rate reference table; no personal data.',
    },
  },
}

export default privacy
