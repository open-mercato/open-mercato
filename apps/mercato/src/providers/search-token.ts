import packageMetadata from '@open-mercato/search-token-provider-postgres/package.json'
import { defineSearchTokenProviderRegistration } from '@open-mercato/shared/lib/search/tokenProvider'

// Search-token providers that index and query HMAC-keyed search tokens.
// Registration is static and side-effect free: the app explicitly lists the
// provider package so bundlers and standalone server traces include it.
//
// Only the stock PostgreSQL provider (`open-mercato/postgres`) is qualified in
// contract version 1. Keep this file server-only and run `yarn generate` after
// adding, moving, or removing it.
export const searchTokenProviders = [
  defineSearchTokenProviderRegistration({
    packageMetadata,
    load: () =>
      import('@open-mercato/search-token-provider-postgres').then(
        ({ searchTokenProvider }) => searchTokenProvider,
      ),
    settings: () => ({}),
  }),
]
