import type { EntityManager } from '@mikro-orm/postgresql'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { BasicQueryEngine, clearEncryptedLikeFieldsCache } from '@open-mercato/shared/lib/query/engine'
import { getSearchModuleConfigs, registerSearchModuleConfigs } from '@open-mercato/shared/modules/search'
import {
  clearSearchFieldPolicyCache,
  isPlaintextBypassField,
  resolveEntitySearchFieldPolicy,
} from '@open-mercato/shared/lib/search/fieldPolicy'
import { clearSearchTokenPresenceCache } from '@open-mercato/shared/lib/search/availability'
import { hashToken } from '@open-mercato/shared/lib/search/tokenize'
import { resolveSearchConfig } from '@open-mercato/shared/lib/search/config'
import { HybridQueryEngine, clearBaseColumnsCache, clearBaseTableExistsCache } from '../lib/engine'
import salesSearchConfig from '../../sales/search'
import phoneCallsSearchConfig from '../../phone_calls/search'
import customersSearchConfig from '../../customers/search'
import staffSearchConfig from '../../staff/search'
import wmsSearchConfig from '../../wms/search'

const database = new Kysely<Record<string, Record<string, unknown>>>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
})

const makeBase = (table: string) => database.selectFrom(`${table} as b`).select('b.id')
type Builder = ReturnType<typeof makeBase>

type HybridInternals = {
  applyColumnFilter: (
    builder: Builder,
    column: string,
    filter: { field: string; op: 'ilike' | 'like'; value: string },
    search: Record<string, unknown>,
  ) => Builder
  resolveKnownEncryptedLikeFields: (
    entity: string,
    tenantId: string | null,
  ) => Promise<Set<string> | null>
}

type BasicInternals = {
  resolveKnownEncryptedLikeFields: (
    entity: string,
    tenantId: string | null,
  ) => Promise<Set<string> | null>
}

function makeRuntime(
  entity: string,
  knownEncryptedFields: Set<string> | null | undefined,
  extra: Record<string, unknown> = {},
) {
  let seq = 0
  const config = {
    enabled: true,
    minTokenLength: 3,
    enablePartials: true,
    hashAlgorithm: 'sha256' as const,
    storeRawTokens: false,
    blocklistedFields: [],
    useIlikeForNonEncryptedFields: false,
  }
  return {
    enabled: true,
    config,
    fieldPolicy: resolveEntitySearchFieldPolicy(entity, config),
    tenantId: 'tenant-1',
    organizationScope: null,
    searchSources: [{ entity, recordIdColumn: 'b.id' }],
    mintAlias: () => `st_${seq++}`,
    encryptedFields: null,
    knownEncryptedFields,
    ...extra,
  }
}

describe('Phase 1 plaintext enum/literal bypass and long-text tokenization (#11831)', () => {
  const originalEnv = { ...process.env }
  let previousConfigs: ReturnType<typeof getSearchModuleConfigs>

  beforeAll(() => {
    previousConfigs = getSearchModuleConfigs()
  })

  beforeEach(() => {
    process.env = { ...originalEnv, OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS: 'false' }
    clearSearchFieldPolicyCache()
    clearSearchTokenPresenceCache()
    clearEncryptedLikeFieldsCache()
    clearBaseColumnsCache()
    clearBaseTableExistsCache()
    registerSearchModuleConfigs([
      salesSearchConfig,
      phoneCallsSearchConfig,
      customersSearchConfig,
      staffSearchConfig,
      wmsSearchConfig,
    ])
  })

  afterAll(() => {
    process.env = originalEnv
    registerSearchModuleConfigs(previousConfigs)
    clearSearchFieldPolicyCache()
  })

  const hybrid = new HybridQueryEngine(
    { getKysely: () => database } as unknown as EntityManager,
    {} as never,
  ) as unknown as HybridInternals

  test('bypasses search_tokens for plaintext enumFields (status) with flag off', () => {
    const entity = 'sales:sales_order'
    const rt = makeRuntime(entity, new Set(['customer_email']))

    const compiled = hybrid.applyColumnFilter(
      makeBase('sales_orders'),
      'b.status',
      { field: 'status', op: 'ilike', value: '%pending%' },
      { ...rt, entity, field: 'status', recordIdColumn: 'b.id' },
    ).compile()

    expect(compiled.sql).not.toContain('search_tokens')
    expect(compiled.sql).toContain('"b"."status" ilike')
    expect(compiled.parameters).toContain('%pending%')
  })

  test('bypasses search_tokens for sales document numbers (suffix and separator queries) with flag off', () => {
    const entity = 'sales:sales_order'
    const rt = makeRuntime(entity, new Set())

    for (const pattern of ['%1207%', '%ZK 1/2026%']) {
      const compiled = hybrid.applyColumnFilter(
        makeBase('sales_orders'),
        'b.order_number',
        { field: 'order_number', op: 'ilike', value: pattern },
        { ...rt, entity, field: 'order_number', recordIdColumn: 'b.id' },
      ).compile()

      expect(compiled.sql).not.toContain('search_tokens')
      expect(compiled.sql).toContain('"b"."order_number" ilike')
      expect(compiled.parameters).toContain(pattern)
    }
  })

  test('bypasses search_tokens declaratively for phone_calls literalSearchFields with flag off', () => {
    const entity = 'phone_calls:phone_call'
    const rt = makeRuntime(entity, new Set(['phone_number']))

    const compiled = hybrid.applyColumnFilter(
      makeBase('phone_calls'),
      'b.external_call_id',
      { field: 'external_call_id', op: 'ilike', value: '%call-ref-99%' },
      { ...rt, entity, field: 'external_call_id', recordIdColumn: 'b.id' },
    ).compile()

    expect(compiled.sql).not.toContain('search_tokens')
    expect(compiled.sql).toContain('"b"."external_call_id" ilike')
    expect(compiled.parameters).toContain('%call-ref-99%')
  })

  test('bypasses search_tokens declaratively for staff:staff_time_entry notes literalSearchFields with flag off (#7018)', () => {
    const entity = 'staff:staff_time_entry'
    const rt = makeRuntime(entity, new Set())
    expect(isPlaintextBypassField(rt.fieldPolicy, 'notes')).toBe(true)

    for (const pattern of ['%QA meeting%', '%Bug UX triage meeting%', '%riage%', '%tria%']) {
      const compiled = hybrid.applyColumnFilter(
        makeBase('staff_time_entries'),
        'b.notes',
        { field: 'notes', op: 'ilike', value: pattern },
        { ...rt, entity, field: 'notes', recordIdColumn: 'b.id' },
      ).compile()

      expect(compiled.sql).not.toContain('search_tokens')
      expect(compiled.sql).toContain('"b"."notes" ilike')
      expect(compiled.parameters).toContain(pattern)
    }

    // Fail closed back to search_tokens when notes is encrypted or encryption map is unavailable.
    for (const known of [new Set(['notes']), null, undefined]) {
      const encryptedRt = makeRuntime(entity, known)
      const compiled = hybrid.applyColumnFilter(
        makeBase('staff_time_entries'),
        'b.notes',
        { field: 'notes', op: 'ilike', value: '%riage%' },
        { ...encryptedRt, entity, field: 'notes', recordIdColumn: 'b.id' },
      ).compile()

      expect(compiled.sql).toContain('search_tokens')
      expect(compiled.sql).not.toContain('"b"."notes" ilike')
    }
  })

  test('bypasses search_tokens declaratively for wms:asn reference_number literalSearchFields with flag off (#14331)', () => {
    const entity = 'wms:asn'
    const rt = makeRuntime(entity, new Set())
    expect(isPlaintextBypassField(rt.fieldPolicy, 'reference_number')).toBe(true)

    for (const pattern of ['%11111111-1111-4111-8111-111111111111%', '%ASN-2026-0042%']) {
      const compiled = hybrid.applyColumnFilter(
        makeBase('wms_asns'),
        'b.reference_number',
        { field: 'reference_number', op: 'ilike', value: pattern },
        { ...rt, entity, field: 'reference_number', recordIdColumn: 'b.id' },
      ).compile()

      expect(compiled.sql).not.toContain('search_tokens')
      expect(compiled.sql).toContain('"b"."reference_number" ilike')
      expect(compiled.parameters).toContain(pattern)
    }

    // Fail closed back to search_tokens when reference_number is encrypted or encryption map is unavailable.
    for (const known of [new Set(['reference_number']), null, undefined]) {
      const encryptedRt = makeRuntime(entity, known)
      const compiled = hybrid.applyColumnFilter(
        makeBase('wms_asns'),
        'b.reference_number',
        { field: 'reference_number', op: 'ilike', value: '%ASN-2026-0042%' },
        { ...encryptedRt, entity, field: 'reference_number', recordIdColumn: 'b.id' },
      ).compile()

      expect(compiled.sql).toContain('search_tokens')
      expect(compiled.sql).not.toContain('"b"."reference_number" ilike')
    }
  })

  test('disables plaintext bypass and keeps search_tokens when encryption_maps marks the field encrypted (or lookup is unknown)', () => {
    const entity = 'sales:sales_order'

    for (const known of [new Set(['order_number']), new Set(['orderNumber']), null, undefined]) {
      const rt = makeRuntime(entity, known)
      const compiled = hybrid.applyColumnFilter(
        makeBase('sales_orders'),
        'b.order_number',
        { field: 'order_number', op: 'ilike', value: '%ORDER-20261207%' },
        { ...rt, entity, field: 'order_number', recordIdColumn: 'b.id' },
      ).compile()

      expect(compiled.sql).toContain('search_tokens')
      expect(compiled.sql).not.toContain('"b"."order_number" ilike')
    }
  })

  test('resolveKnownEncryptedLikeFields unions parent tokenParentSource encryption_maps and fails closed on errors in both engines', async () => {
    const getEncryptedFieldNames = jest.fn(async (entityId: string) => {
      if (entityId === 'customers:customer_person_profile') return ['first_name']
      if (entityId === 'customers:customer_entity') return ['status', 'primary_email']
      return []
    })

    const service = { getEncryptedFieldNames } as any
    const basicWithEnc = new BasicQueryEngine(
      { getKysely: () => database } as unknown as EntityManager,
      undefined,
      () => service,
    ) as unknown as BasicInternals

    const hybridWithEnc = new HybridQueryEngine(
      { getKysely: () => database } as unknown as EntityManager,
      basicWithEnc as unknown as BasicQueryEngine,
      undefined,
      undefined,
      () => service,
    ) as unknown as HybridInternals

    const basicFields = await basicWithEnc.resolveKnownEncryptedLikeFields(
      'customers:customer_person_profile',
      'tenant-1',
    )
    expect(basicFields).toEqual(new Set(['first_name', 'firstName', 'status', 'primary_email', 'primaryEmail']))

    const hybridFields = await hybridWithEnc.resolveKnownEncryptedLikeFields(
      'customers:customer_person_profile',
      'tenant-1',
    )
    expect(hybridFields).toEqual(new Set(['first_name', 'firstName', 'status', 'primary_email', 'primaryEmail']))

    // Fail-closed when encryption service throws
    const failingService = {
      getEncryptedFieldNames: jest.fn(async () => {
        throw new Error('encryption map unavailable')
      }),
    } as any
    const failingBasic = new BasicQueryEngine(
      { getKysely: () => database } as unknown as EntityManager,
      undefined,
      () => failingService,
    ) as unknown as BasicInternals
    const failingHybrid = new HybridQueryEngine(
      { getKysely: () => database } as unknown as EntityManager,
      failingBasic as unknown as BasicQueryEngine,
      undefined,
      undefined,
      () => failingService,
    ) as unknown as HybridInternals

    clearEncryptedLikeFieldsCache()
    await expect(
      failingBasic.resolveKnownEncryptedLikeFields('sales:sales_order', 'tenant-1'),
    ).resolves.toBeNull()
    await expect(
      failingHybrid.resolveKnownEncryptedLikeFields('sales:sales_order', 'tenant-1'),
    ).resolves.toBeNull()
  })

  test('uses non-prefix-pruning query tokenization for longTextFields ("anna annabelle")', () => {
    const entity = 'customers:customer_entity'
    const cfg = resolveSearchConfig()
    const rt = makeRuntime(entity, new Set(['description']))
    const hashAnna = hashToken('anna', cfg)
    const hashAnnabelle = hashToken('annabelle', cfg)

    const compiled = hybrid.applyColumnFilter(
      makeBase('customer_entities'),
      'b.description',
      { field: 'description', op: 'ilike', value: '%anna annabelle%' },
      { ...rt, entity, field: 'description', recordIdColumn: 'b.id' },
    ).compile()

    expect(compiled.sql).toContain('search_tokens')
    expect(compiled.parameters).toContain(hashAnna)
    expect(compiled.parameters).toContain(hashAnnabelle)
    expect(compiled.sql).toContain('having count(distinct')

    // Contrast with non-long-text field: "anna" IS pruned as prefix of "annabelle"
    const shortCompiled = hybrid.applyColumnFilter(
      makeBase('customer_entities'),
      'b.display_name',
      { field: 'display_name', op: 'ilike', value: '%anna annabelle%' },
      { ...makeRuntime(entity, new Set(['display_name'])), entity, field: 'display_name', recordIdColumn: 'b.id' },
    ).compile()
    expect(shortCompiled.parameters).toContain(hashAnnabelle)
    expect(shortCompiled.parameters).not.toContain(hashAnna)
  })
})
