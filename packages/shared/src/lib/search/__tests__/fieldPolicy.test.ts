import {
  clearSearchFieldPolicyCache,
  DEFAULT_SEARCH_ENUM_FIELDS,
  DEFAULT_SEARCH_LONG_TEXT_FIELDS,
  DEFAULT_SEARCH_NON_SEARCHABLE_METADATA_FIELDS,
  extractJsonPathValues,
  extractSearchTokenTexts,
  isKnownNumericSearchField,
  isLongTextSearchField,
  isNumericDecimalString,
  isPlaintextBypassField,
  isTokenExcludedSearchField,
  parseStructuredJsonString,
  resolveEntitySearchFieldPolicy,
  resolveEntityTokenParentSource,
  resolveJsonTokenPathsForField,
  type CompleteResolvedEntitySearchFieldPolicy,
  type ResolvedEntitySearchFieldPolicy,
} from '../fieldPolicy'
import { parseScopedFieldList, resolveSearchConfig } from '../config'
import {
  getSearchModuleConfigs,
  registerSearchModuleConfigs,
  type SearchModuleConfig,
} from '../../../modules/search'
import { clearSearchTokenPresenceCache, createSearchTokenAvailability } from '../availability'

const ENV_KEYS = ['OM_SEARCH_ENUM_FIELDS', 'OM_SEARCH_LITERAL_SEARCH_FIELDS'] as const
const savedEnv: Record<string, string | undefined> = {}
let savedConfigs: SearchModuleConfig[] = []

beforeEach(() => {
  savedConfigs = getSearchModuleConfigs()
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
  registerSearchModuleConfigs([])
  clearSearchFieldPolicyCache()
  clearSearchTokenPresenceCache()
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  registerSearchModuleConfigs(savedConfigs)
  clearSearchFieldPolicyCache()
  clearSearchTokenPresenceCache()
})

describe('parseScopedFieldList', () => {
  it('parses global, entity-scoped, and opt-out entries safely', () => {
    const parsed = parseScopedFieldList(
      'status, -source, sales:sales_order@order_number, -sales:sales_order@status, @bad, entity@',
    )
    expect(parsed.includeGlobal).toEqual(['status'])
    expect(parsed.excludeGlobal).toEqual(['source'])
    expect(parsed.includeByEntity['sales:sales_order']).toEqual(['order_number'])
    expect(parsed.excludeByEntity['sales:sales_order']).toEqual(['status'])
  })
})

describe('resolveEntitySearchFieldPolicy', () => {
  it('uses exact-match defaults separate from substring blocklist', () => {
    const policy = resolveEntitySearchFieldPolicy('customers:customer_deal', resolveSearchConfig())
    expect(DEFAULT_SEARCH_ENUM_FIELDS).toContain('status')
    expect(DEFAULT_SEARCH_LONG_TEXT_FIELDS).toContain('description')
    expect(DEFAULT_SEARCH_NON_SEARCHABLE_METADATA_FIELDS).toContain('appearance_icon')
    expect(DEFAULT_SEARCH_NON_SEARCHABLE_METADATA_FIELDS).toContain('idempotency_key')
    expect(DEFAULT_SEARCH_NON_SEARCHABLE_METADATA_FIELDS).toContain('putaway_key')
    expect(DEFAULT_SEARCH_NON_SEARCHABLE_METADATA_FIELDS).toContain('source_key')
    expect(DEFAULT_SEARCH_NON_SEARCHABLE_METADATA_FIELDS).toContain('applied_receive_idempotency_keys')
    expect(policy.nonSearchableMetadataFields.has('idempotency_key')).toBe(true)
    expect(policy.nonSearchableMetadataFields.has('putaway_key')).toBe(true)
    expect(policy.nonSearchableMetadataFields.has('source_key')).toBe(true)
    expect(policy.nonSearchableMetadataFields.has('applied_receive_idempotency_keys')).toBe(true)

    expect(isPlaintextBypassField(policy, 'status')).toBe(true)
    expect(isPlaintextBypassField(policy, 'SOURCE')).toBe(true)
    // Exact match only — never substring `.includes()`
    expect(isPlaintextBypassField(policy, 'status_notes')).toBe(false)
    expect(isPlaintextBypassField(policy, 'resource_name')).toBe(false)

    expect(isLongTextSearchField(policy, 'description')).toBe(true)
    expect(isLongTextSearchField(policy, 'description_short')).toBe(false)
  })

  it('merges module policies including enabled: false policy-only entries and tokenParentSource', () => {
    registerSearchModuleConfigs([
      {
        entities: [
          {
            entityId: 'phone_calls:phone_call',
            enabled: false,
            aclFeatures: ['phone_calls.view'],
            fieldPolicy: {
              literalSearchFields: ['external_call_id', 'external_conversation_id', 'provider_key'],
              enumFields: ['direction', 'status', 'ingest_status'],
            },
          },
          {
            entityId: 'customers:customer_person_profile',
            enabled: true,
            aclFeatures: ['customers.people.view'],
            tokenParentSource: {
              entityId: 'customers:customer_entity',
              joinTable: 'customer_people',
              profileIdColumn: 'id',
              parentIdColumn: 'entity_id',
              parentFields: ['display_name'],
            },
          },
        ],
      },
    ])

    const callPolicy = resolveEntitySearchFieldPolicy('phone_calls:phone_call', resolveSearchConfig())
    expect(callPolicy.literalSearchFields.has('external_call_id')).toBe(true)
    expect(callPolicy.literalSearchFields.has('external_conversation_id')).toBe(true)
    expect(callPolicy.enumFields.has('ingest_status')).toBe(true)
    expect(isPlaintextBypassField(callPolicy, 'external_call_id')).toBe(true)

    const parentSource = resolveEntityTokenParentSource('customers:customer_person_profile')
    expect(parentSource).toEqual({
      entityId: 'customers:customer_entity',
      joinTable: 'customer_people',
      profileIdColumn: 'id',
      parentIdColumn: 'entity_id',
      parentFields: ['display_name'],
    })
  })

  it('applies OM_SEARCH_ENUM_FIELDS and OM_SEARCH_LITERAL_SEARCH_FIELDS precedence with opt-outs', () => {
    process.env.OM_SEARCH_ENUM_FIELDS = '-status,sales:sales_order@status,custom_enum,-customers:customer_deal@source'
    process.env.OM_SEARCH_LITERAL_SEARCH_FIELDS = 'sales:sales_order@external_ref,global_code,-sales:sales_quote@global_code'

    const cfg = resolveSearchConfig()
    const orderPolicy = resolveEntitySearchFieldPolicy('sales:sales_order', cfg)
    const quotePolicy = resolveEntitySearchFieldPolicy('sales:sales_quote', cfg)
    const dealPolicy = resolveEntitySearchFieldPolicy('customers:customer_deal', cfg)

    expect(orderPolicy.enumFields.has('status')).toBe(true)
    expect(orderPolicy.enumFields.has('custom_enum')).toBe(true)
    expect(quotePolicy.enumFields.has('status')).toBe(false)
    expect(dealPolicy.enumFields.has('source')).toBe(false)

    expect(orderPolicy.literalSearchFields.has('external_ref')).toBe(true)
    expect(orderPolicy.literalSearchFields.has('global_code')).toBe(true)
    expect(quotePolicy.literalSearchFields.has('global_code')).toBe(false)
  })

  it('shares globalThis config registry and availability cache across isolated module instances', async () => {
    registerSearchModuleConfigs([
      {
        entities: [
          {
            entityId: 'sales:sales_order',
            enabled: true,
            aclFeatures: ['sales.orders.view'],
            fieldPolicy: { literalSearchFields: ['order_number'] },
          },
        ],
      },
    ])

    let probeCalls = 0
    const makeAvailability = (factory: typeof createSearchTokenAvailability) =>
      factory({
        getDb: () => ({
          selectFrom: (table: string) => ({
            select: () => ({
              where: () => ({
                execute: async () => (table === 'search_token_entity_types' ? [{ id: 1, name: 'sales:sales_order' }] : []),
                where: () => ({
                  limit: () => ({
                    executeTakeFirst: async () => {
                      probeCalls += 1
                      return { one: 1 }
                    },
                  }),
                }),
                limit: () => ({
                  executeTakeFirst: async () => {
                    probeCalls += 1
                    return { one: 1 }
                  },
                }),
              }),
            }),
          }),
        }),
        getConfig: () => ({ enabled: true }),
        applyOrganizationScope: (q) => q,
        logDebug: () => undefined,
      })

    const av1 = makeAvailability(createSearchTokenAvailability)
    expect(await av1.hasTokens('sales:sales_order', 't1', null)).toBe(true)
    expect(probeCalls).toBe(1)

    let isolatedPolicyHasOrderNumber = false
    let isolatedClearPresence: (() => void) | undefined
    let isolatedFactory: typeof createSearchTokenAvailability | undefined
    jest.isolateModules(() => {
      const fp = require('../fieldPolicy') as typeof import('../fieldPolicy')
      const av = require('../availability') as typeof import('../availability')
      isolatedPolicyHasOrderNumber = fp.resolveEntitySearchFieldPolicy('sales:sales_order').literalSearchFields.has('order_number')
      isolatedFactory = av.createSearchTokenAvailability
      isolatedClearPresence = av.clearSearchTokenPresenceCache
    })

    expect(isolatedPolicyHasOrderNumber).toBe(true)
    // Second isolated module instance reuses the cached presence entry without re-probing DB
    const av2 = makeAvailability(isolatedFactory!)
    expect(await av2.hasTokens('sales:sales_order', 't1', null)).toBe(true)
    expect(probeCalls).toBe(1)

    // Clearing from the second module clears the first module's view too
    isolatedClearPresence!()
    const av3 = makeAvailability(createSearchTokenAvailability)
    expect(await av3.hasTokens('sales:sales_order', 't1', null)).toBe(true)
    expect(probeCalls).toBe(2)
  })

  it('resolves tokenExcluded and jsonTokenPaths across snake_case and camelCase variants', () => {
    registerSearchModuleConfigs([
      {
        entities: [
          {
            entityId: 'sales:sales_order',
            enabled: true,
            aclFeatures: ['sales.orders.view'],
            fieldPolicy: {
              tokenExcluded: ['totals_snapshot', 'addressCustomValues', 'cf:secret_blob'],
              jsonTokenPaths: {
                customer_snapshot: ['customer.displayName', 'contact.firstName'],
              },
            },
          },
        ],
      },
    ])

    const policy = resolveEntitySearchFieldPolicy('sales:sales_order', resolveSearchConfig())
    expect(isTokenExcludedSearchField(policy, 'totals_snapshot')).toBe(true)
    expect(isTokenExcludedSearchField(policy, 'totalsSnapshot')).toBe(true)
    expect(isTokenExcludedSearchField(policy, 'address_custom_values')).toBe(true)
    expect(isTokenExcludedSearchField(policy, 'addressCustomValues')).toBe(true)
    expect(isTokenExcludedSearchField(policy, 'cf:secret_blob')).toBe(true)
    expect(isTokenExcludedSearchField(policy, 'cf:secretBlob')).toBe(true)
    expect(isTokenExcludedSearchField(policy, 'order_number')).toBe(false)

    expect(resolveJsonTokenPathsForField(policy, 'customer_snapshot')).toEqual([
      'customer.displayName',
      'contact.firstName',
    ])
    expect(resolveJsonTokenPathsForField(policy, 'customerSnapshot')).toEqual([
      'customer.displayName',
      'contact.firstName',
    ])
    expect(resolveJsonTokenPathsForField(policy, 'totals_snapshot')).toBeUndefined()
  })

  it('keeps ResolvedEntitySearchFieldPolicy backward-compatible while returning complete fields from resolveEntitySearchFieldPolicy', () => {
    // Downstream modules constructing the prior exported shape without the new optional members must still compile.
    const legacyPolicy: ResolvedEntitySearchFieldPolicy = {
      enumFields: new Set(['status']),
      longTextFields: new Set(['description']),
      literalSearchFields: new Set(['order_number']),
      nonSearchableMetadataFields: new Set(['icon']),
    }
    expect(isTokenExcludedSearchField(legacyPolicy, 'totals_snapshot')).toBe(false)
    expect(resolveJsonTokenPathsForField(legacyPolicy, 'customer_snapshot')).toBeUndefined()
    expect(isKnownNumericSearchField('order_number', legacyPolicy)).toBe(false)

    // The resolver returns guaranteed populated fields on CompleteResolvedEntitySearchFieldPolicy.
    const resolved: CompleteResolvedEntitySearchFieldPolicy = resolveEntitySearchFieldPolicy(
      'sales:sales_order',
      resolveSearchConfig(),
    )
    expect(resolved.tokenExcludedFields.size).toBe(0)
    expect(resolved.jsonTokenPaths.size).toBe(0)
  })
})

describe('JSON and numeric token value guards', () => {
  it('classifies known numeric columns separately from literal and text fields', () => {
    const orderPolicy: ResolvedEntitySearchFieldPolicy = {
      enumFields: new Set(['status']),
      longTextFields: new Set(['comments']),
      literalSearchFields: new Set(['order_number', 'custom_numeric_code', 'amount']),
      nonSearchableMetadataFields: new Set(),
    }

    expect(isKnownNumericSearchField('quantity', orderPolicy)).toBe(true)
    expect(isKnownNumericSearchField('reserved_quantity', orderPolicy)).toBe(true)
    expect(isKnownNumericSearchField('tax_rate', orderPolicy)).toBe(true)
    expect(isKnownNumericSearchField('discount_percent', orderPolicy)).toBe(true)
    expect(isKnownNumericSearchField('unit_price_net', orderPolicy)).toBe(true)
    expect(isKnownNumericSearchField('grand_total_gross_amount', orderPolicy)).toBe(true)
    expect(isKnownNumericSearchField('grandTotalGrossAmount', orderPolicy)).toBe(true)
    expect(isKnownNumericSearchField('latitude', orderPolicy)).toBe(true)
    expect(isKnownNumericSearchField('longitude', orderPolicy)).toBe(true)
    expect(isKnownNumericSearchField('amount_currency', orderPolicy)).toBe(true)
    expect(isKnownNumericSearchField('debit', orderPolicy)).toBe(true)
    expect(isKnownNumericSearchField('credit', orderPolicy)).toBe(true)

    // Literal identifiers, text columns, and custom fields are never classified as numeric columns
    expect(isKnownNumericSearchField('order_number', orderPolicy)).toBe(false)
    expect(isKnownNumericSearchField('quote_number', orderPolicy)).toBe(false)
    expect(isKnownNumericSearchField('sku', orderPolicy)).toBe(false)
    expect(isKnownNumericSearchField('name', orderPolicy)).toBe(false)
    expect(isKnownNumericSearchField('postal_code', orderPolicy)).toBe(false)
    expect(isKnownNumericSearchField('cf:amount', orderPolicy)).toBe(false)
    // Explicit literalSearchFields always win even if the column name matches a numeric name
    expect(isKnownNumericSearchField('amount', orderPolicy)).toBe(false)
  })

  it('suppresses PostgreSQL decimal strings without touching codes, phones, postal codes, or versions', () => {
    expect(isNumericDecimalString('0.0000')).toBe(true)
    expect(isNumericDecimalString('23.00')).toBe(true)
    expect(isNumericDecimalString('-12.50')).toBe(true)
    expect(isNumericDecimalString(' +100.25 ')).toBe(true)

    expect(isNumericDecimalString('ORD-2026-0001')).toBe(false)
    expect(isNumericDecimalString('SKU-12345')).toBe(false)
    expect(isNumericDecimalString('+48123456789')).toBe(false)
    expect(isNumericDecimalString('00-950')).toBe(false)
    expect(isNumericDecimalString('90210')).toBe(false)
    expect(isNumericDecimalString('1.2.3')).toBe(false)
  })

  it('detects structured JSON objects/arrays and falls back to plain text on invalid JSON', () => {
    expect(parseStructuredJsonString('{"subtotalNetAmount":100}')).toEqual({
      isJson: true,
      parsed: { subtotalNetAmount: 100 },
    })
    expect(parseStructuredJsonString('["UPS123","DHL456"]')).toEqual({
      isJson: true,
      parsed: ['UPS123', 'DHL456'],
    })
    expect(parseStructuredJsonString('[URGENT] call customer back')).toEqual({ isJson: false })
    expect(parseStructuredJsonString('{not valid json}')).toEqual({ isJson: false })
    expect(parseStructuredJsonString('123.45')).toEqual({ isJson: false })
  })

  it('extracts only declared jsonTokenPaths from both JSON strings and JS objects, never object keys', () => {
    const payload = {
      subtotalNetAmount: 123.45,
      secretKeyName: 'hidden',
      customer: {
        displayName: 'Acme Corp',
        primaryEmail: 'billing@acme.example',
        personProfile: { firstName: 'Jane' },
      },
      contact: {
        lastName: 'Doe',
      },
    }
    const paths = ['customer.displayName', 'customer.primaryEmail', 'customer.personProfile.firstName', 'contact.lastName']

    // Unconfigured JSON object string emits nothing (never keys)
    expect(extractSearchTokenTexts(JSON.stringify(payload))).toEqual([])
    expect(extractSearchTokenTexts(payload)).toEqual([])

    // Configured JSON object string and unencrypted JS object emit identical values
    const fromString = extractSearchTokenTexts(JSON.stringify(payload), paths)
    const fromObject = extractSearchTokenTexts(payload, paths)
    expect(fromString).toEqual(['Acme Corp', 'billing@acme.example', 'Jane', 'Doe'])
    expect(fromObject).toEqual(fromString)

    // Plain JSON array of strings keeps primitive string values; decimal suppression is opt-in for known numeric fields
    expect(extractSearchTokenTexts(JSON.stringify(['TRACK-001', 'TRACK-002', '0.0000', { nested: 'no' }]))).toEqual([
      'TRACK-001',
      'TRACK-002',
      '0.0000',
    ])
    expect(
      extractSearchTokenTexts(
        JSON.stringify(['TRACK-001', 'TRACK-002', '0.0000', { nested: 'no' }]),
        undefined,
        { suppressDecimalStrings: true },
      ),
    ).toEqual(['TRACK-001', 'TRACK-002'])

    // Plain text starting with `[` or `{` is preserved when not valid JSON
    expect(extractSearchTokenTexts('[URGENT] ship today')).toEqual(['[URGENT] ship today'])

    // Decimal-shaped strings stay intact by default (e.g. literal document number "123.456")
    expect(extractSearchTokenTexts('123.456')).toEqual(['123.456'])
    expect(extractSearchTokenTexts(['0.0000', 'SKU-999'])).toEqual(['0.0000', 'SKU-999'])

    // Decimal strings are filtered out when suppressDecimalStrings is enabled for known numeric fields
    expect(extractSearchTokenTexts('0.0000', undefined, { suppressDecimalStrings: true })).toEqual([])
    expect(extractSearchTokenTexts(['0.0000', 'SKU-999'], undefined, { suppressDecimalStrings: true })).toEqual([
      'SKU-999',
    ])

    // Prototype traversal is blocked
    expect(extractJsonPathValues(payload, ['__proto__.toString', 'constructor.name'])).toEqual([])
  })
})
