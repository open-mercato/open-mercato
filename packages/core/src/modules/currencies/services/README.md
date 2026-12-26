# Currency Services

## ExchangeRateService

The `ExchangeRateService` provides a high-level API to retrieve exchange rates with automatic fetching and daily fallback capabilities.

### Features

- **Database-first retrieval**: Checks for existing rates in the database before fetching
- **Automatic fetching**: If no rate is found, automatically fetches from registered providers
- **Daily fallback**: Recursively searches previous days if rates are not available
- **Multi-provider support**: Returns all rates from different providers for the same currency pair and date
- **Batch operations**: Efficiently fetch multiple currency pairs at once

### Publication dates and refreshes

Daily reads use the requested UTC calendar date. For NBP Table C and Raiffeisen
Bank Polska, a quote belongs to its publication day in Europe/Warsaw. Stored
timestamps keep the original instant. If a day has multiple publications for
one source and rate type, both lookup paths return the last one. Manual rates
and NBP averages still match exact UTC midnight. When multiple quotes match,
exact UTC sources come first in source order, followed by NBP Table C and
Raiffeisen. Each source sorts its quotes by type. A fallback reports the
matched day as UTC midnight in `actualDate`.

A refresh preserves deleted publications, including their undo version. The
provider result reports `reason: deleted` when it skipped deleted quotes and
counts only stored rates. `reason: no_pairs` indicates a missing currency pair.
An empty publication day is a successful response with zero quotes. Unknown or
unavailable providers include errors in both the provider entry and the summary.

### Basic Usage

```typescript
import type { ExchangeRateService } from './services/exchangeRateService'

// Get the service from DI container
const exchangeRateService = container.resolve<ExchangeRateService>('exchangeRateService')

// Get exchange rate for a specific date
const result = await exchangeRateService.getRate({
  fromCurrencyCode: 'USD',
  toCurrencyCode: 'EUR',
  date: new Date('2024-01-15'),
  scope: {
    tenantId: 'tenant-123',
    organizationId: 'org-456',
  },
})

// result.rates contains all rates from different providers
// result.actualDate shows which date was actually used (might be earlier than requested)
if (result.rates.length > 0) {
  console.log(`Found ${result.rates.length} rates`)
  console.log(`Best rate: ${result.rates[0].rate}`)
  console.log(`From provider: ${result.rates[0].source}`)
  console.log(`Date used: ${result.actualDate}`)
} else {
  console.log('No rates found')
}
```

### Options

```typescript
const result = await exchangeRateService.getRate({
  fromCurrencyCode: 'USD',
  toCurrencyCode: 'EUR',
  date: new Date(),
  scope: { tenantId, organizationId },
  options: {
    maxDaysBack: 30,      // Maximum days to look back (default: 30)
    autoFetch: true,      // Fetch from providers if not found (default: true)
    provider: 'nbp_average', // Optional exact registered provider
    rateType: 'average',  // Optional exact rate type
  },
})
```

### Selecting official NBP average rates

`nbp_average` is an explicit-only provider for official NBP tables A and B. Existing
unfiltered calls continue to use default providers and do not fetch or return its rows.
Select it together with the `average` type when a consumer needs the official published
foreign-currency-to-PLN rate:

```typescript
const result = await exchangeRateService.getRate({
  fromCurrencyCode: 'EUR',
  toCurrencyCode: 'PLN',
  date: new Date('2026-08-24T00:00:00.000Z'),
  scope: { tenantId, organizationId },
  options: { provider: 'nbp_average', rateType: 'average' },
})
```

The returned row retains the official NBP publication number in its read-only
`externalReference` field. Manual create and update payloads intentionally cannot set it.
Manual create requests using `source: 'nbp_average'` are stored as `manual`; changing
another source to `nbp_average` through a manual update also keeps the row manual.
Other source strings, including legacy `NBP`, retain their existing behavior.
An official lookup requires a nonblank publication reference, so stored rows without
one do not prevent auto-fetch or fallback to a genuine publication. Re-fetching can
repair such a row in place. Editing a published fact detaches its source and reference;
activation, metadata and same-value edits preserve provenance, and undo restores it.

### Rate Types

Exchange rates include a `type` field indicating the bank's perspective:
- **`buy`**: Rate when the bank buys foreign currency (from bank's perspective)
- **`sell`**: Rate when the bank sells foreign currency (from bank's perspective)  
- **`average`**: Official average rate published by NBP tables A or B
- **`null`**: Unspecified or not applicable

The type field is informational and helps users understand which perspective a rate represents. Since rates are stored as directional currency pairs (e.g., USD→PLN for "buy" and PLN→USD for "sell"), you select the appropriate rate by specifying the correct currency pair direction:

```typescript
// Get the "buy" rate (bank buys USD, you sell USD for PLN)
// This is stored as USD→PLN with type='buy'
const buyRate = await exchangeRateService.getRate({
  fromCurrencyCode: 'USD',
  toCurrencyCode: 'PLN',
  date: new Date(),
  scope: { tenantId, organizationId }
})

// Get the "sell" rate (bank sells USD, you buy USD with PLN)
// This is stored as PLN→USD with type='sell'
const sellRate = await exchangeRateService.getRate({
  fromCurrencyCode: 'PLN',
  toCurrencyCode: 'USD',
  date: new Date(),
  scope: { tenantId, organizationId }
})
```

Providers automatically set the type when fetching rates:
- **NBP**: Uses bid (buy) and ask (sell) rates - creates two directional pairs
- **NBP average**: Uses table-A/B `mid` rates - creates only foreign-currency→PLN pairs
- **Raiffeisen**: Uses buy and sell rates - creates two directional pairs
- **Manual entries**: Users can specify the type or leave it null

### Date Validation

The service validates that the requested date is not in the future:

- **Today is allowed**: You can request rates for the current date
- **Future dates are rejected**: Requesting rates for tomorrow or later will throw an error
- **No minimum date**: Historical dates (even very old ones) are accepted

```typescript
// ✅ This works - today's date
const result = await exchangeRateService.getRate({
  fromCurrencyCode: 'USD',
  toCurrencyCode: 'EUR',
  date: new Date(), // Today
  scope: { tenantId, organizationId },
})

// ✅ This works - historical date
const historicalResult = await exchangeRateService.getRate({
  fromCurrencyCode: 'USD',
  toCurrencyCode: 'EUR',
  date: new Date('1950-01-01'), // Very old date is OK
  scope: { tenantId, organizationId },
})

// ❌ This throws an error
const tomorrow = new Date()
tomorrow.setDate(tomorrow.getDate() + 1)
await exchangeRateService.getRate({
  fromCurrencyCode: 'USD',
  toCurrencyCode: 'EUR',
  date: tomorrow, // Error: Cannot get exchange rate for a future date
  scope: { tenantId, organizationId },
})
```

### Batch Operations

```typescript
// Fetch multiple currency pairs at once
const results = await exchangeRateService.getRates({
  pairs: [
    { fromCurrencyCode: 'USD', toCurrencyCode: 'EUR' },
    { fromCurrencyCode: 'USD', toCurrencyCode: 'GBP' },
    { fromCurrencyCode: 'EUR', toCurrencyCode: 'PLN' },
  ],
  date: new Date(),
  scope: { tenantId, organizationId },
})

// Access results by currency pair
const usdToEur = results.get('USD/EUR')
if (usdToEur && usdToEur.rates.length > 0) {
  console.log(`USD/EUR rate: ${usdToEur.rates[0].rate}`)
}
```

### Error Handling in Batch Operations

When using `getRates()`, errors are captured in the result's `error` field instead of being thrown. This allows partial success when fetching multiple pairs.

```typescript
const results = await exchangeRateService.getRates({
  pairs: [
    { fromCurrencyCode: 'USD', toCurrencyCode: 'EUR' },  // Valid
    { fromCurrencyCode: 'USD', toCurrencyCode: 'USD' },  // Error: same currency
    { fromCurrencyCode: 'GBP', toCurrencyCode: 'JPY' },  // May not have data
  ],
  date: new Date(),
  scope: { tenantId, organizationId },
})

// Check each result for errors or empty data
for (const [key, result] of results.entries()) {
  if (result.error) {
    // Operation failed with an error
    console.error(`Failed to get rate for ${key}: ${result.error.message}`)
  } else if (result.rates.length > 0) {
    // Success - got at least one rate
    console.log(`${key}: ${result.rates[0].rate}`)
  } else {
    // No error, but no data found either
    console.log(`${key}: No rates found`)
  }
}
```

### Daily Fallback Behavior

If a rate is not found for the requested date, the service will:

1. Check the database for the exact date
2. If not found and `autoFetch=true`, fetch from providers
3. If still not found, check the previous day
4. Repeat up to `maxDaysBack` days

This ensures you get the most recent available rate even if data for specific dates is missing.

### Example: Converting Currency Amounts

```typescript
async function convertAmount(
  amount: number,
  fromCurrency: string,
  toCurrency: string,
  date: Date,
  scope: { tenantId: string; organizationId: string }
): Promise<number | null> {
  const exchangeRateService = container.resolve<ExchangeRateService>('exchangeRateService')
  
  const result = await exchangeRateService.getRate({
    fromCurrencyCode: fromCurrency,
    toCurrencyCode: toCurrency,
    date,
    scope,
  })

  if (result.rates.length === 0) {
    return null // No rate available
  }

  // Use the first rate (or implement your own provider selection logic)
  const rate = parseFloat(result.rates[0].rate)
  return amount * rate
}

// Usage
const usdAmount = 100
const eurAmount = await convertAmount(
  usdAmount,
  'USD',
  'EUR',
  new Date(),
  { tenantId: 'tenant-123', organizationId: 'org-456' }
)

if (eurAmount !== null) {
  console.log(`${usdAmount} USD = ${eurAmount.toFixed(2)} EUR`)
}
```

### Choosing Between Multiple Providers

When multiple providers return rates, you can implement your own selection logic:

```typescript
const result = await exchangeRateService.getRate({
  fromCurrencyCode: 'USD',
  toCurrencyCode: 'EUR',
  date: new Date(),
  scope: { tenantId, organizationId },
})

if (result.rates.length > 1) {
  // Option 1: Use a specific provider
  const nbpRate = result.rates.find(r => r.source === 'NBP')
  
  // Option 2: Use the average
  const sum = result.rates.reduce((acc, r) => acc + parseFloat(r.rate), 0)
  const averageRate = sum / result.rates.length
  
  // Option 3: Use the lowest/highest rate
  const rates = result.rates.map(r => parseFloat(r.rate))
  const lowestRate = Math.min(...rates)
  const highestRate = Math.max(...rates)
}
```

## RateFetchingService

The `RateFetchingService` is a lower-level service that handles fetching and storing rates from external providers. It's used internally by `ExchangeRateService` but can also be used directly.

### Direct Usage

```typescript
import type { RateFetchingService } from './services/rateFetchingService'

const rateFetchingService = container.resolve<RateFetchingService>('rateFetchingService')

// Fetch rates for a specific date
const result = await rateFetchingService.fetchRatesForDate(
  new Date('2024-01-15'),
  { tenantId: 'tenant-123', organizationId: 'org-456' }
)

console.log(`Fetched ${result.totalFetched} rates`)
console.log(`By provider:`, result.byProvider)
console.log(`Errors:`, result.errors)
```

### Which Currencies Get Rates

`fetchRatesForDate` first resolves the set of currency codes worth storing rates for, then filters
every provider response against it — a rate is kept only when **both** legs of its pair are in the
set. The set is every currency in the tenant/organization scope that is not soft-deleted.

`isActive` deliberately plays no part here. That flag answers whether a currency may be **selected**
for something new (it gates `api/currencies/options`, the `?isActive` list filter and the
exchange-rate form's currency select), which says nothing about whether records already denominated
in it must stay convertible. Deactivating a currency while existing records still reference it is
the normal way to grandfather it, and those records keep needing a rate — otherwise conversions out
of the currency start failing once the stored rates fall outside the consumer's lookback window.
`ExchangeRateService` defaults to `maxDaysBack: 30`, but consumers override it — the deal-value
conversions in `customers/api/deals/{aggregate,summary}` pass `maxDaysBack: 60`, so a currency that
stopped accruing rates drops out of pipeline totals (`convertedAll: false`, no error surfaced)
roughly 60 days later.

**Soft delete is the only thing that stops a currency from accruing rates.** `deletedAt` excludes it
from the set; nothing else does, `isActive` included.

Reaching `deletedAt` takes two steps, in this order, because `deleteCurrencyCommand` refuses the
delete while the currency still has live rates — the very rates fetching keeps writing
(`storeRates` stores each one with `isActive: true`):

1. Delete or deactivate every `exchange_rates` row whose `fromCurrencyCode` or `toCurrencyCode` is
   the currency, otherwise `DELETE /api/currencies/currencies` answers
   `400 Cannot delete currency XXX because it has N active exchange rate(s)`.
2. Soft-delete the currency, with no fetch in between. Any fetch in that window — the "Fetch rates"
   button, `mercato currencies fetch-rates`, or `ExchangeRateService`'s `autoFetch` (which defaults
   to `true`) — recreates the rates and re-blocks the delete.

There is deliberately **no reversible way to pause rate accrual for a single currency**. An earlier
draft of this change added a `Currency.fetchRatesWhenInactive` opt-in column for exactly that and it
was dropped: an extra column to express "grandfathered but still convertible" is the state
`isActive: false` already describes, and the cost of keeping a currency in the set is bounded (see
below). Soft delete is the terminal off-switch, not a pause.

Note that both bundled providers (NBP, Raiffeisen) return `[]` outright when `PLN` is missing from
the set, so a `PLN` that fell out of it silenced the entire provider rather than just `PLN`'s own
pairs — another reason the set is not narrowed by selectability.

Keeping the set wide costs no extra provider calls: both providers fetch a full table in a single
request per date and the set is applied locally. The only cost is additional `exchange_rates` rows,
bounded by what the provider returns anyway.

### When to Use RateFetchingService Directly

- Scheduled/batch fetching of rates
- Administrative operations
- When you want explicit control over the fetching process

### When to Use ExchangeRateService

- Business logic that needs exchange rates
- Currency conversion in orders, quotes, etc.
- When you want automatic fallback and caching

## Architecture

```
┌─────────────────────────┐
│  ExchangeRateService   │  ← High-level, business-focused
│  (Get rates with       │
│   automatic fetching)  │
└───────────┬─────────────┘
            │ uses
            ▼
┌─────────────────────────┐
│  RateFetchingService   │  ← Low-level, provider-focused
│  (Fetch and store)     │
└───────────┬─────────────┘
            │ uses
            ▼
┌─────────────────────────┐
│   Rate Providers       │
│   (NBP, Raiffeisen,    │
│    Custom, etc.)       │
└─────────────────────────┘
```

## DI Registration

Both services are automatically registered in the DI container:

```typescript
// In your code
const exchangeRateService = container.resolve<ExchangeRateService>('exchangeRateService')
const rateFetchingService = container.resolve<RateFetchingService>('rateFetchingService')
```

### Editing published rates

`PUT /api/currencies/exchange-rates` delegates to `currencies.exchange_rates.update`.
For a row with an `externalReference`, changing its rate, either currency, effective
instant, source, or type converts the row to source `manual` and clears the reference.
The edited row remains available as manual data; an explicit official-provider lookup
cannot return it as a publication. The resulting manual pair/date/source key is checked
for duplicates before the write, using the existing conflict response.

Activation and metadata edits preserve publication provenance. Re-submitting the same
facts also preserves it: rates are compared as exact decimals, dates as instants, and
currency/source values after the existing input normalization. Audit snapshots retain
both states. Scoped undo restores the original facts, source, and reference, and queues
the update side effects after persistence.

During the fetch-rates REST compatibility bridge, provider lists may contain repeated
entries and more than twenty entries. Both the request and mutation-guard payload retain
these shapes when forwarded to the fetching service.
