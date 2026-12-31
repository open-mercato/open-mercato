import * as fieldPolicyModule from '@open-mercato/shared/lib/search/fieldPolicy'
import {
  clearSearchFieldPolicyCache,
} from '@open-mercato/shared/lib/search/fieldPolicy'
import { resolveSearchConfig } from '@open-mercato/shared/lib/search/config'
import { tokenizeText } from '@open-mercato/shared/lib/search/tokenize'
import { deriveSearchTokenKeySet, hashSearchToken } from '@open-mercato/shared/lib/search/tokenKey'
import {
  getSearchModuleConfigs,
  registerSearchModuleConfigs,
  type SearchModuleConfig,
} from '@open-mercato/shared/modules/search'
import {
  getActiveSearchTokenProvider,
} from '@open-mercato/shared/lib/search/tokenProvider'
import { searchConfig as salesSearchConfig } from '../../sales/search'
import { searchConfig as phoneCallsSearchConfig } from '../../phone_calls/search'
import { searchConfig as warrantyClaimsSearchConfig } from '../../warranty_claims/search'
import { searchConfig as customersSearchConfig } from '../../customers/search'
import { searchConfig as catalogSearchConfig } from '../../catalog/search'
import { buildIndexDocument, rebuildAggregateSearchField } from '../lib/document'
import {
  buildCompactSearchTokenRows,
  collectNormalizedSearchTokens,
  replaceSearchTokensForRecord,
} from '../lib/search-tokens'

jest.mock('@open-mercato/shared/lib/encryption/kms', () => ({
  createKmsService: jest.fn(() => ({})),
  resolveEncryptionMode: jest.fn(() => 'disabled'),
}))

const REGISTERED_MODULE_CONFIGS: SearchModuleConfig[] = [
  salesSearchConfig,
  phoneCallsSearchConfig,
  warrantyClaimsSearchConfig,
  customersSearchConfig,
  catalogSearchConfig,
]

describe('search_tokens fieldPolicy, JSON, and decimal guards', () => {
  const originalSearchEnabled = process.env.OM_SEARCH_ENABLED
  const originalEncryption = process.env.TENANT_DATA_ENCRYPTION
  let savedConfigs: SearchModuleConfig[] = []

  beforeEach(() => {
    savedConfigs = getSearchModuleConfigs()
    process.env.OM_SEARCH_ENABLED = 'true'
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    registerSearchModuleConfigs(REGISTERED_MODULE_CONFIGS)
    clearSearchFieldPolicyCache()
  })

  afterEach(() => {
    registerSearchModuleConfigs(savedConfigs)
    clearSearchFieldPolicyCache()
    if (originalSearchEnabled === undefined) delete process.env.OM_SEARCH_ENABLED
    else process.env.OM_SEARCH_ENABLED = originalSearchEnabled
    if (originalEncryption === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalEncryption
  })

  it('produces zero tokens for every tokenExcluded field across registered search configs (plaintext, encrypted, and fail-closed)', () => {
    const checkedFields: string[] = []

    for (const moduleConfig of REGISTERED_MODULE_CONFIGS) {
      for (const entity of moduleConfig.entities) {
        const tokenExcluded = entity.fieldPolicy?.tokenExcluded ?? []
        if (!tokenExcluded.length) continue

        for (const field of tokenExcluded) {
          checkedFields.push(`${entity.entityId}.${field}`)
          const doc = {
            [field]: 'SensitiveTokenValue ShouldNeverBeIndexed',
          }

          // Plaintext
          expect(
            collectNormalizedSearchTokens({
              entityType: entity.entityId,
              recordId: 'rec-1',
              doc,
              guardCiphertext: false,
              encryptedFields: new Set(),
            }),
          ).toEqual([])

          // Encrypted
          expect(
            collectNormalizedSearchTokens({
              entityType: entity.entityId,
              recordId: 'rec-1',
              doc,
              guardCiphertext: false,
              encryptedFields: new Set([field]),
            }),
          ).toEqual([])

          // Fail-closed sentinel (encryptedFields: null)
          expect(
            collectNormalizedSearchTokens({
              entityType: entity.entityId,
              recordId: 'rec-1',
              doc,
              guardCiphertext: false,
              encryptedFields: null,
            }),
          ).toEqual([])
        }
      }
    }

    // Ensure the audit exercised real sales + phone_calls entries
    expect(checkedFields).toContain('sales:sales_order.totals_snapshot')
    expect(checkedFields).toContain('sales:sales_quote.totals_snapshot')
    expect(checkedFields).toContain('sales:sales_order_line.uom_snapshot')
    expect(checkedFields).toContain('phone_calls:phone_call.raw_snapshot')
  })

  it('keeps legacy fieldPolicy.excluded encrypted text columns token-searchable for backward compatibility', () => {
    const tokens = collectNormalizedSearchTokens({
      entityType: 'warranty_claims:warranty_claim',
      recordId: 'wc-1',
      doc: {
        notes: 'Compressor vibration warranty inspection',
      },
      guardCiphertext: false,
      encryptedFields: new Set(['notes']),
    })

    const values = tokens.map((entry) => entry.token)
    expect(values).toContain('compressor')
    expect(values).toContain('vibration')
  })

  it('never emits JSON key tokens from encrypted JSON strings on unconfigured fields', () => {
    const rawJson = JSON.stringify({
      subtotalNetAmount: 100,
      secretKeyName: 'val',
      nestedObject: { internalFlagKey: 'enabled' },
    })

    const tokens = collectNormalizedSearchTokens({
      entityType: 'sales:sales_order',
      recordId: 'ord-1',
      doc: {
        order_number: 'ORD-2026-0001',
        unconfigured_json_blob: rawJson,
        totals_snapshot: rawJson,
      },
      guardCiphertext: false,
      encryptedFields: new Set(['unconfigured_json_blob', 'totals_snapshot']),
    })

    const tokenValues = new Set(tokens.map((entry) => entry.token))
    const fields = new Set(tokens.map((entry) => entry.field))

    expect(fields).toEqual(new Set(['order_number']))
    expect(tokenValues.has('subtotalnetamount')).toBe(false)
    expect(tokenValues.has('secretkeyname')).toBe(false)
    expect(tokenValues.has('internalflagkey')).toBe(false)
    expect(tokenValues.has('ord')).toBe(true)
    expect(tokenValues.has('0001')).toBe(true)
  })

  it.each(['sales:sales_order', 'sales:sales_quote'])(
    'extracts only declared customer_snapshot paths on %s identically for encrypted JSON strings and unencrypted objects',
    (entityType) => {
      const customerSnapshot = {
        customer: {
          id: '11111111-1111-4111-8111-111111111111',
          displayName: 'Nordic Robotics Sp',
          primaryEmail: 'orders@nordicrobotics.example',
          primaryPhone: '+48 501 202 303',
          internalRiskScore: 'DoNotIndexSecretMarker',
          personProfile: {
            firstName: 'Katarzyna',
            lastName: 'Nowak',
          },
        },
        contact: {
          firstName: 'Marek',
          lastName: 'Zielinski',
          department: 'IgnoredDepartmentValue',
        },
      }
      const totalsSnapshot = {
        subtotalNetAmount: 1234.56,
        grandTotalGrossAmount: 1518.51,
      }
      const addressSnapshot = {
        city: 'Krakow',
        streetKey: 'Florianska',
      }

      const encryptedTokens = collectNormalizedSearchTokens({
        entityType,
        recordId: 'doc-1',
        doc: {
          customer_snapshot: JSON.stringify(customerSnapshot),
          totals_snapshot: JSON.stringify(totalsSnapshot),
          shipping_method_snapshot: JSON.stringify({ carrierCode: 'DHL', serviceLevel: 'EXPRESS' }),
          payment_method_snapshot: JSON.stringify({ providerKey: 'stripe' }),
          delivery_window_snapshot: JSON.stringify({ timezone: 'Europe/Warsaw' }),
          billing_address_snapshot: JSON.stringify(addressSnapshot),
          shipping_address_snapshot: JSON.stringify(addressSnapshot),
          metadata: JSON.stringify({ sourceSystemKey: 'erp-sync' }),
        },
        guardCiphertext: false,
        encryptedFields: new Set([
          'customer_snapshot',
          'totals_snapshot',
          'shipping_method_snapshot',
          'payment_method_snapshot',
          'delivery_window_snapshot',
          'billing_address_snapshot',
          'shipping_address_snapshot',
          'metadata',
        ]),
      })

      const unencryptedTokens = collectNormalizedSearchTokens({
        entityType,
        recordId: 'doc-1',
        doc: {
          customer_snapshot: customerSnapshot,
          totals_snapshot: totalsSnapshot,
          metadata: { sourceSystemKey: 'erp-sync' },
        },
        guardCiphertext: false,
        encryptedFields: new Set(),
      })

      expect(new Set(encryptedTokens.map((entry) => entry.field))).toEqual(new Set(['customer_snapshot']))
      expect(encryptedTokens.map((entry) => entry.token).sort()).toEqual(
        unencryptedTokens.map((entry) => entry.token).sort(),
      )

      const values = new Set(encryptedTokens.map((entry) => entry.token))
      // Allowlisted customer + contact values ARE indexed
      expect(values.has('nordic')).toBe(true)
      expect(values.has('robotics')).toBe(true)
      expect(values.has('nordicrobotics')).toBe(true)
      expect(values.has('katarzyna')).toBe(true)
      expect(values.has('nowak')).toBe(true)
      expect(values.has('marek')).toBe(true)
      expect(values.has('zielinski')).toBe(true)
      expect(values.has('501')).toBe(true)

      // JSON keys and non-allowlisted fields are NEVER indexed
      expect(values.has('displayname')).toBe(false)
      expect(values.has('primaryemail')).toBe(false)
      expect(values.has('personprofile')).toBe(false)
      expect(values.has('subtotalnetamount')).toBe(false)
      expect(values.has('donotindexsecretmarker')).toBe(false)
      expect(values.has('ignoreddepartmentvalue')).toBe(false)
      expect(values.has('krakow')).toBe(false)
      expect(values.has('stripe')).toBe(false)
    },
  )

  it('skips PostgreSQL numeric/decimal strings while preserving document numbers, SKUs, phones, postal codes, and bracketed text', () => {
    const lineTokens = collectNormalizedSearchTokens({
      entityType: 'sales:sales_order_line',
      recordId: 'line-1',
      doc: {
        name: 'Industrial Pump',
        description: '[URGENT] Handle with care',
        sku: 'SKU-00450',
        quantity: '0.0000',
        reserved_quantity: '0.0000',
        returned_quantity: '0.0000',
        tax_rate: '23.0000',
        discount_percent: '10.00',
        unit_price_net: '199.99',
        uom_snapshot: JSON.stringify({ code: 'pcs', factor: 1 }),
      },
      guardCiphertext: false,
      encryptedFields: new Set(),
    })

    const lineFields = new Set(lineTokens.map((entry) => entry.field))
    expect(lineFields).toEqual(new Set(['name', 'description', 'sku']))
    const lineValues = new Set(lineTokens.map((entry) => entry.token))
    expect(lineValues.has('000')).toBe(false)
    expect(lineValues.has('0000')).toBe(false)
    expect(lineValues.has('199')).toBe(false)
    expect(lineValues.has('urgent')).toBe(true)
    expect(lineValues.has('00450')).toBe(true)

    const identifierTokens = collectNormalizedSearchTokens({
      entityType: 'sales:sales_document_address',
      recordId: 'addr-1',
      doc: {
        postal_code: '00-950',
        phone: '+48 500 600 700',
        city: 'Warsaw',
        latitude: '52.229700',
        longitude: '21.012200',
        custom_values: JSON.stringify({ gateCode: '9999' }),
      },
      guardCiphertext: false,
      encryptedFields: new Set(['postal_code', 'city', 'custom_values']),
    })

    const addrFields = new Set(identifierTokens.map((entry) => entry.field))
    expect(addrFields).toEqual(new Set(['postal_code', 'phone', 'city']))
    const addrValues = new Set(identifierTokens.map((entry) => entry.token))
    expect(addrValues.has('950')).toBe(true)
    expect(addrValues.has('500')).toBe(true)
    expect(addrValues.has('warsaw')).toBe(true)
    expect(addrValues.has('229700')).toBe(false)
    expect(addrValues.has('9999')).toBe(false)
  })

  it('keeps tokenExcluded fields in compactDeleteCandidateFields so updates purge stale tokens', async () => {
    const provider = getActiveSearchTokenProvider()
    const replaceSpy = jest.spyOn(provider, 'replaceForRecord').mockResolvedValueOnce(undefined)

    try {
      await replaceSearchTokensForRecord(
        {} as never,
        {
          entityType: 'sales:sales_order',
          recordId: '11111111-1111-4111-8111-111111111111',
          tenantId: '22222222-2222-4222-8222-222222222222',
          organizationId: '33333333-3333-4333-8333-333333333333',
          doc: {
            order_number: 'ORD-2026-0009',
            totals_snapshot: JSON.stringify({ subtotalNetAmount: 50 }),
            metadata: JSON.stringify({ source: 'api' }),
          },
          guardCiphertext: false,
          encryptedFields: new Set(['totals_snapshot', 'metadata']),
        },
        { scopeDeleteToDocFields: true },
      )

      expect(replaceSpy).toHaveBeenCalledTimes(1)
      const callInput = (replaceSpy.mock.calls as unknown as Array<[unknown, {
        compactDeleteCandidateFields: readonly string[]
        tokens: Array<{ field: string; token: string }>
      }]>)[0][1]
      expect(callInput.compactDeleteCandidateFields).toContain('totals_snapshot')
      expect(callInput.compactDeleteCandidateFields).toContain('metadata')
      expect(callInput.tokens.every((t) => t.field === 'order_number')).toBe(true)
    } finally {
      replaceSpy.mockRestore()
    }
  })

  it('applies the same tokenExcluded, jsonTokenPaths, and decimal guards to aggregate search_text', () => {
    const row = {
      order_number: 'ORD-2026-0077',
      grand_total_gross_amount: '150.0000',
      customer_snapshot: JSON.stringify({
        customer: { displayName: 'Baltic Logistics', internalFlag: 'secret' },
      }),
      totals_snapshot: JSON.stringify({ subtotalNetAmount: 120 }),
      metadata: JSON.stringify({ internalKey: 'opaque' }),
    }

    const built = buildIndexDocument(row, [], {}, { entityType: 'sales:sales_order' })
    const rebuilt = rebuildAggregateSearchField(built, { entityType: 'sales:sales_order' })

    expect(rebuilt.search_text).toContain('ORD-2026-0077')
    expect(rebuilt.search_text).toContain('Baltic Logistics')
    expect(rebuilt.search_text).not.toContain('subtotalNetAmount')
    expect(rebuilt.search_text).not.toContain('internalKey')
    expect(rebuilt.search_text).not.toContain('internalFlag')
    expect(rebuilt.search_text).not.toContain('150.0000')
  })

  it('resolves entity field policy once per document in attachAggregateSearchField and parses each JSON field once in collectNormalizedSearchTokens', () => {
    const resolvePolicySpy = jest.spyOn(fieldPolicyModule, 'resolveEntitySearchFieldPolicy')
    const extractTextsSpy = jest.spyOn(fieldPolicyModule, 'extractSearchTokenTexts')

    try {
      const doc = {
        order_number: 'ORD-2026-0099',
        status: 'confirmed',
        currency_code: 'USD',
        customer_snapshot: JSON.stringify({ customer: { displayName: 'Single Parse Corp' } }),
        totals_snapshot: JSON.stringify({ subtotalNetAmount: 100 }),
        metadata: JSON.stringify({ key: 'val' }),
        comments: 'Priority dispatch',
      }

      buildIndexDocument(doc, [], {}, { entityType: 'sales:sales_order' })
      expect(resolvePolicySpy).toHaveBeenCalledTimes(1)

      extractTextsSpy.mockClear()
      collectNormalizedSearchTokens({
        entityType: 'sales:sales_order',
        recordId: 'ord-single-parse',
        doc,
        guardCiphertext: false,
        encryptedFields: new Set(['customer_snapshot', 'totals_snapshot', 'metadata', 'comments']),
      })

      const customerSnapshotCalls = extractTextsSpy.mock.calls.filter(
        ([value]) => value === doc.customer_snapshot,
      )
      expect(customerSnapshotCalls).toHaveLength(1)
    } finally {
      resolvePolicySpy.mockRestore()
      extractTextsSpy.mockRestore()
    }
  })

  it.each([
    { entityType: 'sales:sales_order', numberField: 'order_number', docNumber: '123.456', amountField: 'grand_total_gross_amount', amount: '987.6500' },
    { entityType: 'sales:sales_quote', numberField: 'quote_number', docNumber: '2026.001', amountField: 'subtotal_net_amount', amount: '456.7800' },
  ])(
    'preserves decimal-shaped literal identifier $numberField=$docNumber from writer to token search while suppressing $amountField',
    async ({ entityType, numberField, docNumber, amountField, amount }) => {
      const tenantId = '11111111-1111-4111-8111-111111111111'
      const organizationId = '22222222-2222-4222-8222-222222222222'
      const recordId = '33333333-3333-4333-8333-333333333333'
      const doc = {
        [numberField]: docNumber,
        [amountField]: amount,
      }

      // 1. Aggregate search_text preserves the decimal-shaped document number and omits the numeric amount column
      const built = buildIndexDocument(doc, [], { tenantId, organizationId }, { entityType })
      const rebuilt = rebuildAggregateSearchField(built, { entityType })
      expect(rebuilt.search_text).toContain(docNumber)
      expect(rebuilt.search_text).not.toContain(amount)

      // 2. Token writer emits compact rows for the literal identifier (both plaintext and encrypted) and none for the numeric amount
      const keySet = deriveSearchTokenKeySet(Buffer.alloc(32, 0x11), { tenantId })
      const fieldIds = new Map<string, number>([
        [numberField, 1],
        [amountField, 2],
      ])

      for (const encryptedFields of [new Set<string>(), new Set<string>([numberField])]) {
        const rows = buildCompactSearchTokenRows(
          {
            entityType,
            recordId,
            tenantId,
            organizationId,
            doc,
            guardCiphertext: false,
            encryptedFields,
          },
          keySet,
          10,
          fieldIds,
        )

        expect(rows.length).toBeGreaterThan(0)
        expect(rows.every((row) => row.field === 1)).toBe(true)

        // 3. Simulate TokenSearchStrategy query lookup: every query word hashes to a written compact token row
        const queryTokens = tokenizeText(docNumber, resolveSearchConfig()).tokens
        expect(queryTokens.length).toBeGreaterThan(0)
        const keyMaterial = encryptedFields.has(numberField) ? keySet.encrypted : keySet.plaintext
        const writtenHashes = new Set(rows.map((row) => row.token_hash))
        for (const queryToken of queryTokens) {
          const { hash } = hashSearchToken(queryToken, keyMaterial)
          expect(writtenHashes.has(hash)).toBe(true)
        }

        // Numeric amount column values produce zero written tokens and do not match search
        const amountTokens = tokenizeText(amount, resolveSearchConfig()).tokens
        for (const amountToken of amountTokens) {
          const { hash } = hashSearchToken(amountToken, keySet.plaintext)
          expect(writtenHashes.has(hash)).toBe(false)
        }
      }
    },
  )

  it('skips raw UUID values in non-hashOnly columns while keeping non-UUID text and hashOnly UUID lookups (#14331)', () => {
    const actorUuid = '11111111-1111-4111-8111-111111111111'
    const assigneeUuid = '22222222-2222-4222-8222-222222222222'
    const paddedUuid = '  33333333-3333-4333-8333-333333333333  '

    const uuidTokens = collectNormalizedSearchTokens({
      entityType: 'wms:inventory_movement',
      recordId: 'mov-1',
      doc: {
        performed_by: actorUuid,
        assigned_by: assigneeUuid,
        assigned_to: paddedUuid,
        mixed_refs: [actorUuid, 'Dock-Alpha'],
        notes: 'Received pallet',
      },
      guardCiphertext: false,
      encryptedFields: new Set(),
    })

    const uuidFields = new Set(uuidTokens.map((entry) => entry.field))
    expect(uuidFields.has('performed_by')).toBe(false)
    expect(uuidFields.has('assigned_by')).toBe(false)
    expect(uuidFields.has('assigned_to')).toBe(false)
    expect(uuidFields).toEqual(new Set(['mixed_refs', 'notes']))
    expect(uuidTokens.some((entry) => entry.field === 'mixed_refs' && entry.token === 'dock')).toBe(true)
    expect(uuidTokens.some((entry) => entry.field === 'mixed_refs' && entry.token === 'alpha')).toBe(true)
    expect(uuidTokens.some((entry) => entry.token === '11111111')).toBe(false)

    // Non-UUID text in the same columns still tokenizes normally
    const textTokens = collectNormalizedSearchTokens({
      entityType: 'wms:inventory_movement',
      recordId: 'mov-2',
      doc: {
        performed_by: 'warehouse-clerk',
        assigned_by: 'supervisor-jan',
        assigned_to: 'picker-team',
      },
      guardCiphertext: false,
      encryptedFields: new Set(),
    })

    const textFields = new Set(textTokens.map((entry) => entry.field))
    expect(textFields).toEqual(new Set(['performed_by', 'assigned_by', 'assigned_to']))
    expect(textTokens.some((entry) => entry.field === 'performed_by' && entry.token === 'warehouse')).toBe(true)
    expect(textTokens.some((entry) => entry.field === 'assigned_by' && entry.token === 'supervisor')).toBe(true)
    expect(textTokens.some((entry) => entry.field === 'assigned_to' && entry.token === 'picker')).toBe(true)

    // hashOnly UUID fields (e.g. warranty_claims:warranty_claim.customer_id) remain exempt and emit exact segment tokens without partials
    const hashOnlyTokens = collectNormalizedSearchTokens({
      entityType: 'warranty_claims:warranty_claim',
      recordId: 'wc-uuid-1',
      doc: {
        customer_id: actorUuid,
      },
      guardCiphertext: false,
      encryptedFields: new Set(),
    })

    expect(hashOnlyTokens.length).toBeGreaterThan(0)
    expect(hashOnlyTokens.every((entry) => entry.field === 'customer_id')).toBe(true)
    expect(hashOnlyTokens.map((entry) => entry.token)).toEqual(['11111111', '1111', '4111', '8111', '111111111111'])
  })

  it('retains UUID-valued non-_id fields in compactDeleteCandidateFields so updates purge stale UUID tokens (#14331)', async () => {
    const provider = getActiveSearchTokenProvider()
    const replaceSpy = jest.spyOn(provider, 'replaceForRecord').mockResolvedValueOnce(undefined)

    try {
      await replaceSearchTokensForRecord(
        {} as never,
        {
          entityType: 'wms:inventory_movement',
          recordId: '11111111-1111-4111-8111-111111111111',
          tenantId: '22222222-2222-4222-8222-222222222222',
          organizationId: '33333333-3333-4333-8333-333333333333',
          doc: {
            performed_by: '44444444-4444-4444-8444-444444444444',
            assigned_by: '55555555-5555-4555-8555-555555555555',
            assigned_to: '66666666-6666-4666-8666-666666666666',
            notes: 'Cycle count adjustment',
          },
          guardCiphertext: false,
          encryptedFields: new Set(),
        },
        { scopeDeleteToDocFields: true },
      )

      expect(replaceSpy).toHaveBeenCalledTimes(1)
      const callInput = (replaceSpy.mock.calls as unknown as Array<[unknown, {
        compactDeleteCandidateFields: readonly string[]
        tokens: Array<{ field: string; token: string }>
      }]>)[0][1]
      expect(callInput.compactDeleteCandidateFields).toContain('performed_by')
      expect(callInput.compactDeleteCandidateFields).toContain('assigned_by')
      expect(callInput.compactDeleteCandidateFields).toContain('assigned_to')
      expect(callInput.tokens.every((t) => t.field === 'notes')).toBe(true)
    } finally {
      replaceSpy.mockRestore()
    }
  })

  it('produces zero tokens by default for technical deduplication keys (#14331)', () => {
    const tokens = collectNormalizedSearchTokens({
      entityType: 'wms:inventory_movement',
      recordId: 'mov-dedup-1',
      doc: {
        idempotency_key: 'idem:recv-2026-00991',
        putaway_key: 'putaway:bin-a1:0042',
        source_key: 'erp-sync:batch-8812',
        applied_receive_idempotency_keys: ['idem:line-1', 'idem:line-2'],
        notes: 'Stock transfer',
      },
      guardCiphertext: false,
      encryptedFields: new Set(),
    })

    const fields = new Set(tokens.map((entry) => entry.field))
    expect(fields).toEqual(new Set(['notes']))
  })
})
