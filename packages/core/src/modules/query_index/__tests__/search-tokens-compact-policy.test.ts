import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { recordIndexerError } from '@open-mercato/shared/lib/indexers/error-log'
import { clearSearchFieldPolicyCache } from '@open-mercato/shared/lib/search/fieldPolicy'
import { setSearchTokenStorageModeForTests } from '@open-mercato/shared/lib/search/storageMode'
import {
  clearSearchTokenKeyCache,
  hashSearchToken,
  resolveSearchTokenWriteKey,
  resolveSearchTokenWriteKeySet,
} from '@open-mercato/shared/lib/search/tokenKey'
import { getSearchModuleConfigs, registerSearchModuleConfigs } from '@open-mercato/shared/modules/search'
import staffSearchConfig from '../../staff/search'
import customersSearchConfig from '../../customers/search'
import queryIndexCli from '../cli'
import {
  acquireSearchTokenShadowLocks,
  buildCompactSearchTokenRows,
  buildSearchTokenRows,
  collectNormalizedSearchTokens,
  isSearchTokenUuid,
  isTokenExcludedEntityType,
  replaceSearchTokensForRecord,
  resolveEncryptedFieldsForTokenPolicy,
} from '../lib/search-tokens'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const RECORD_UUID = '33333333-3333-4333-8333-333333333333'

describe('Phase 2 search token compact policy & HMAC writer', () => {
  const originalEnv = { ...process.env }
  let previousConfigs: ReturnType<typeof getSearchModuleConfigs>

  beforeAll(() => {
    previousConfigs = getSearchModuleConfigs()
    registerSearchModuleConfigs([customersSearchConfig, staffSearchConfig, {
      entities: [{ entityId: 'example:todo', fieldPolicy: { excluded: ['notes'] } }],
    }])
    clearSearchFieldPolicyCache()
  })

  beforeEach(() => {
    process.env = { ...originalEnv }
    process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    delete process.env.OM_SEARCH_LONG_TEXT_PARTIALS
  })

  afterAll(() => {
    process.env = originalEnv
    registerSearchModuleConfigs(previousConfigs)
    clearSearchFieldPolicyCache()
  })

  it.each([
    ['staff:staff_time_project', ['hourlyRate', 'budget_value', 'budget_kind', 'budgetWarnAtPercent', 'currency_code', 'customer_snapshot']],
    ['staff:staff_time_entry', ['rate_override_amount', 'rateCurrencyCode']],
    ['staff:staff_time_report', ['totalAmount', 'customerSnapshot', 'currency_code']],
  ] as const)('never indexes restricted fields on %s, including encrypted columns', (entityType, fields) => {
    const tokens = collectNormalizedSearchTokens({
      entityType, recordId: RECORD_UUID, tenantId: TENANT_ID, organizationId: ORG_ID,
      doc: { name: 'Visible', ...Object.fromEntries(fields.map((field) => [field, 'restricted'])) },
      encryptedFields: null,
      guardCiphertext: false,
    })
    expect(tokens.some((row) => row.token === 'visible')).toBe(true)
    expect(tokens.some((row) => row.token === 'restricted')).toBe(false)
  })

  it('preserves hashed lookups when notes are excluded only from plaintext providers', () => {
    const tokens = collectNormalizedSearchTokens({
      entityType: 'example:todo', recordId: RECORD_UUID, tenantId: TENANT_ID, organizationId: ORG_ID,
      doc: { notes: 'searchable' }, encryptedFields: new Set(['notes']), guardCiphertext: false,
    })
    expect(tokens.some((row) => row.token === 'searchable')).toBe(true)
  })

  it('drops search_text unconditionally even when doc provides it', () => {
    const tokens = collectNormalizedSearchTokens({
      entityType: 'customers:customer_entity',
      recordId: RECORD_UUID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      doc: {
        display_name: 'Ada Lovelace',
        search_text: 'Ada Lovelace extra aggregate token',
      },
      guardCiphertext: false,
    })

    expect(tokens.some((row) => row.field === 'search_text')).toBe(false)
    expect(tokens.some((row) => row.field === 'display_name' && row.token === 'lovelace')).toBe(true)
  })

  it('hashes a declared tax identifier without indexing foreign keys, prefixes, or raw tokens', async () => {
    process.env.OM_SEARCH_STORE_RAW_TOKENS = 'true'
    const params = {
      entityType: 'customers:customer_company_profile',
      recordId: RECORD_UUID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      doc: {
        tax_id: 'QA1234567890',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        entity_id: RECORD_UUID,
      },
      encryptedFields: new Set(['tax_id']),
      guardCiphertext: false,
    }
    const keySet = await resolveSearchTokenWriteKeySet({ tenantId: null }, { env: process.env })
    const encryptedToken = hashSearchToken('qa1234567890', keySet.encrypted)

    expect(collectNormalizedSearchTokens(params)).toEqual([
      { field: 'tax_id', token: 'qa1234567890', domain: 'encrypted' },
    ])
    expect(buildCompactSearchTokenRows(params, keySet, 3, new Map([['tax_id', 7]]))).toEqual([
      {
        entity_type: 3,
        entity_id: RECORD_UUID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        field: 7,
        token_hash: encryptedToken.hash,
        key_version: encryptedToken.keyVersion,
      },
    ])
    expect(buildSearchTokenRows(params)).toEqual([
      expect.objectContaining({ field: 'tax_id', token_hash: expect.any(String), token: null }),
    ])
  })

  it('omits plaintext enumFields and nonSearchableMetadataFields, but retains them when encrypted or fail-closed', () => {
    const doc = {
      display_name: 'Acme Corp',
      status: 'active',
      currency_code: 'USD',
      color: '#ff00aa',
      icon: 'building',
    }

    const plaintextTokens = collectNormalizedSearchTokens({
      entityType: 'customers:customer_entity',
      recordId: RECORD_UUID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      doc,
      encryptedFields: new Set(),
      guardCiphertext: false,
    })
    const plaintextFields = new Set(plaintextTokens.map((row) => row.field))
    expect(plaintextFields.has('display_name')).toBe(true)
    expect(plaintextFields.has('status')).toBe(false)
    expect(plaintextFields.has('currency_code')).toBe(false)
    expect(plaintextFields.has('color')).toBe(false)
    expect(plaintextFields.has('icon')).toBe(false)

    const encryptedStatusTokens = collectNormalizedSearchTokens({
      entityType: 'customers:customer_entity',
      recordId: RECORD_UUID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      doc,
      encryptedFields: new Set(['status']),
      guardCiphertext: false,
    })
    const encryptedFields = new Set(encryptedStatusTokens.map((row) => row.field))
    expect(encryptedFields.has('status')).toBe(true)
    expect(encryptedFields.has('color')).toBe(false)

    // Fail-closed sentinel (encryptedFields === null): keep enum/metadata tokens rather than dropping encrypted ones.
    const failClosedTokens = collectNormalizedSearchTokens({
      entityType: 'customers:customer_entity',
      recordId: RECORD_UUID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      doc,
      encryptedFields: null,
      guardCiphertext: false,
    })
    expect(new Set(failClosedTokens.map((row) => row.field)).has('status')).toBe(true)
  })

  it('fails closed in resolveEncryptedFieldsForTokenPolicy when encryption lookup throws or encryptedCustomFields is null', async () => {
    expect(
      await resolveEncryptedFieldsForTokenPolicy({
        entityType: 'customers:customer_entity',
        tenantId: TENANT_ID,
        encryptedCustomFields: null,
      }),
    ).toBeNull()

    const failingEncryption = {
      getEncryptedFieldNames: jest.fn(async () => {
        throw new Error('db unreachable')
      }),
    }
    expect(
      await resolveEncryptedFieldsForTokenPolicy({
        entityType: 'customers:customer_entity',
        tenantId: TENANT_ID,
        encryption: failingEncryption,
        candidateDoc: { status: 'open' },
      }),
    ).toBeNull()

    // Missing encryption ALWAYS fails closed when TENANT_DATA_ENCRYPTION is enabled — even when
    // candidateDoc has no enum/metadata policy-omit candidates — because encrypted PII base
    // columns must be resolved for 2-domain HKDF key selection (#11995).
    expect(
      await resolveEncryptedFieldsForTokenPolicy({
        entityType: 'customers:customer_entity',
        tenantId: TENANT_ID,
        candidateDoc: { status: 'open' },
      }),
    ).toBeNull()
    expect(
      await resolveEncryptedFieldsForTokenPolicy({
        entityType: 'customers:customer_entity',
        tenantId: TENANT_ID,
        encryptedCustomFields: new Set(['secret_code']),
      }),
    ).toBeNull()
    expect(
      await resolveEncryptedFieldsForTokenPolicy({
        entityType: 'customers:customer_entity',
        tenantId: TENANT_ID,
        encryptedCustomFields: new Set(['secret_code']),
        candidateDoc: { display_name: 'Ada Lovelace' },
      }),
    ).toBeNull()

    // With an encryption service and NO enum/meta columns in candidateDoc, getEncryptedFieldNames
    // MUST still be called (no candidateDoc short-circuit) so PII base columns get the encrypted domain.
    const piiEncryption = {
      getEncryptedFieldNames: jest.fn(async () => ['display_name', 'primaryEmail']),
    }
    const resolvedWithPiiDoc = await resolveEncryptedFieldsForTokenPolicy({
      entityType: 'customers:customer_entity',
      tenantId: TENANT_ID,
      encryption: piiEncryption,
      encryptedCustomFields: new Set(['secret_code']),
      candidateDoc: { display_name: 'Ada Lovelace', primary_email: 'ada@example.com' },
    })
    expect(piiEncryption.getEncryptedFieldNames).toHaveBeenCalledTimes(1)
    expect(resolvedWithPiiDoc?.has('display_name')).toBe(true)
    expect(resolvedWithPiiDoc?.has('primary_email')).toBe(true)
    expect(resolvedWithPiiDoc?.has('cf:secret_code')).toBe(true)

    // When TENANT_DATA_ENCRYPTION is explicitly disabled, missing encryption returns the Set instead of null.
    process.env.TENANT_DATA_ENCRYPTION = 'false'
    const resolvedDisabled = await resolveEncryptedFieldsForTokenPolicy({
      entityType: 'customers:customer_entity',
      tenantId: TENANT_ID,
      encryptedCustomFields: new Set(['secret_code']),
      candidateDoc: { status: 'open' },
    })
    expect(resolvedDisabled?.has('cf:secret_code')).toBe(true)
    delete process.env.TENANT_DATA_ENCRYPTION

    // CamelCase names from encryption_maps (e.g. `lifecycleStage`) expand to snake_case (`lifecycle_stage`).
    const camelEncryption = {
      getEncryptedFieldNames: jest.fn(async () => ['lifecycleStage']),
    }
    const resolvedCamel = await resolveEncryptedFieldsForTokenPolicy({
      entityType: 'customers:customer_entity',
      tenantId: TENANT_ID,
      encryption: camelEncryption,
      candidateDoc: { lifecycle_stage: 'vip' },
    })
    expect(resolvedCamel?.has('lifecycle_stage')).toBe(true)

    // Organization-scoped encryption_maps are resolved when organizationId is provided (and parent entity inherits it).
    const orgEncryption = {
      getEncryptedFieldNames: jest.fn(async (_entity: string, _tenant: string | null | undefined, orgId?: string | null) =>
        orgId === ORG_ID ? ['org_secret'] : []),
    }
    const resolvedOrg = await resolveEncryptedFieldsForTokenPolicy({
      entityType: 'customers:customer_person_profile',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      encryption: orgEncryption,
    })
    expect(orgEncryption.getEncryptedFieldNames).toHaveBeenCalledWith(
      'customers:customer_person_profile',
      TENANT_ID,
      ORG_ID,
      { ignoreRuntimeHealth: true },
    )
    expect(orgEncryption.getEncryptedFieldNames).toHaveBeenCalledWith(
      'customers:customer_entity',
      TENANT_ID,
      ORG_ID,
      { ignoreRuntimeHealth: true },
    )
    expect(resolvedOrg?.has('org_secret')).toBe(true)

    // buildCompactSearchTokenRows rejects a plaintext token when given an encrypted-domain single key material.
    const keySet = await resolveSearchTokenWriteKeySet({ tenantId: null }, { env: process.env })
    expect(() =>
      buildCompactSearchTokenRows(
        {
          entityType: 'customers:customer_entity',
          recordId: RECORD_UUID,
          tenantId: null,
          organizationId: null,
          doc: { notes: 'public text' },
          encryptedFields: new Set(),
        },
        keySet.encrypted,
        1,
        new Map([['notes', 1]]),
      ),
    ).toThrow(/plaintext fields cannot use an encrypted-domain key/i)
  })

  it('tokenizes longTextFields and multiline custom fields whole-word by default and allows OM_SEARCH_LONG_TEXT_PARTIALS opt-in', () => {
    const doc = {
      title: 'Quarterly',
      description: 'Architecture',
      'cf:bio': 'Engineering',
    }

    const defaultTokens = collectNormalizedSearchTokens({
      entityType: 'customers:customer_deal',
      recordId: RECORD_UUID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      doc,
      multilineCustomFields: new Set(['cf:bio']),
      guardCiphertext: false,
    })

    const titleTokens = defaultTokens.filter((row) => row.field === 'title').map((row) => row.token)
    const descTokens = defaultTokens.filter((row) => row.field === 'description').map((row) => row.token)
    const bioTokens = defaultTokens.filter((row) => row.field === 'cf:bio').map((row) => row.token)

    expect(titleTokens).toContain('qua')
    expect(titleTokens).toContain('quarterly')
    expect(descTokens).toEqual(['architecture'])
    expect(bioTokens).toEqual(['engineering'])

    process.env.OM_SEARCH_LONG_TEXT_PARTIALS = 'true'
    const partialTokens = collectNormalizedSearchTokens({
      entityType: 'customers:customer_deal',
      recordId: RECORD_UUID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      doc,
      multilineCustomFields: new Set(['cf:bio']),
      guardCiphertext: false,
    })
    expect(partialTokens.filter((row) => row.field === 'description').map((row) => row.token)).toContain('arc')
    expect(partialTokens.filter((row) => row.field === 'cf:bio').map((row) => row.token)).toContain('eng')
  })

  it('omits parent-copied fields on child profile entities', () => {
    const tokens = collectNormalizedSearchTokens({
      entityType: 'customers:customer_person_profile',
      recordId: RECORD_UUID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      doc: {
        first_name: 'Ada',
        last_name: 'Lovelace',
        display_name: 'Ada Lovelace',
        primary_email: 'ada@example.com',
        primary_phone: '+48123456789',
      },
      guardCiphertext: false,
    })

    const fields = new Set(tokens.map((row) => row.field))
    expect(fields.has('first_name')).toBe(true)
    expect(fields.has('last_name')).toBe(true)
    expect(fields.has('display_name')).toBe(false)
    expect(fields.has('primary_email')).toBe(false)
    expect(fields.has('primary_phone')).toBe(false)
  })

  it('excludes reserved system entity types and audit logs from tokenization', () => {
    expect(isTokenExcludedEntityType('query_index:search_token')).toBe(true)
    expect(isTokenExcludedEntityType('query_index:search_token_entity_type')).toBe(true)
    expect(isTokenExcludedEntityType('query_index:search_token_field')).toBe(true)
    expect(isTokenExcludedEntityType('query_index:search_token_backfill_state')).toBe(true)
    expect(isTokenExcludedEntityType('query_index:entity_index_row')).toBe(true)
    expect(isTokenExcludedEntityType('audit_logs:action_log')).toBe(true)
    expect(isTokenExcludedEntityType('customers:customer_entity')).toBe(false)

    const rows = collectNormalizedSearchTokens({
      entityType: 'query_index:search_token',
      recordId: RECORD_UUID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      doc: { title: 'should never index' },
      guardCiphertext: false,
    })
    expect(rows).toEqual([])
  })

  it('builds compact int8 HMAC rows with 2-domain HKDF separation, key_version, and skips non-UUID recordIds', async () => {
    expect(isSearchTokenUuid(RECORD_UUID)).toBe(true)
    expect(isSearchTokenUuid('not-a-uuid')).toBe(false)

    const keySet = await resolveSearchTokenWriteKeySet({ tenantId: null }, { env: process.env })
    expect(keySet).not.toBeNull()
    expect(keySet.plaintext.keyVersion).toBe(keySet.encrypted.keyVersion)
    expect(keySet.plaintext.key.equals(keySet.encrypted.key)).toBe(false)

    const fieldIds = new Map<string, number>([
      ['display_name', 7],
      ['primary_email', 8],
      ['cf:private_note', 9],
      ['cf:public_note', 10],
    ])
    const compactRows = buildCompactSearchTokenRows(
      {
        entityType: 'customers:customer_entity',
        recordId: RECORD_UUID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        doc: {
          display_name: 'Əli',
          primary_email: 'Əli',
          'cf:private_note': 'Əli',
          'cf:public_note': 'Əli',
        },
        encryptedFields: new Set(['primaryEmail', 'CF:private_note']),
        guardCiphertext: false,
      },
      keySet,
      3,
      fieldIds,
    )

    expect(compactRows.length).toBeGreaterThan(0)
    const expectedPlain = hashSearchToken('eli', keySet.plaintext)
    const expectedEncrypted = hashSearchToken('eli', keySet.encrypted)
    expect(expectedPlain.hash).not.toBe(expectedEncrypted.hash)
    expect(expectedPlain.keyVersion).toBe(expectedEncrypted.keyVersion)

    expect(compactRows).toContainEqual({
      entity_type: 3,
      entity_id: RECORD_UUID,
      organization_id: ORG_ID,
      tenant_id: TENANT_ID,
      field: 7,
      token_hash: expectedPlain.hash,
      key_version: expectedPlain.keyVersion,
    })
    expect(compactRows).toContainEqual({
      entity_type: 3,
      entity_id: RECORD_UUID,
      organization_id: ORG_ID,
      tenant_id: TENANT_ID,
      field: 8,
      token_hash: expectedEncrypted.hash,
      key_version: expectedEncrypted.keyVersion,
    })
    expect(compactRows).toContainEqual({
      entity_type: 3,
      entity_id: RECORD_UUID,
      organization_id: ORG_ID,
      tenant_id: TENANT_ID,
      field: 9,
      token_hash: expectedEncrypted.hash,
      key_version: expectedEncrypted.keyVersion,
    })
    expect(compactRows).toContainEqual({
      entity_type: 3,
      entity_id: RECORD_UUID,
      organization_id: ORG_ID,
      tenant_id: TENANT_ID,
      field: 10,
      token_hash: expectedPlain.hash,
      key_version: expectedPlain.keyVersion,
    })

    // Single plaintext SearchTokenKeyMaterial must refuse to hash encrypted-domain tokens.
    const plaintextOnlyKey = await resolveSearchTokenWriteKey({ tenantId: null }, { env: process.env })
    expect(() =>
      buildCompactSearchTokenRows(
        {
          entityType: 'customers:customer_entity',
          recordId: RECORD_UUID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          doc: { primary_email: 'ada@example.com' },
          encryptedFields: new Set(['primary_email']),
          guardCiphertext: false,
        },
        plaintextOnlyKey,
        3,
        fieldIds,
      ),
    ).toThrow(/SearchTokenKeySet/)

    const uppercaseUuid = '33333333-3333-4333-8333-33333333333A'
    const normalizedRows = buildCompactSearchTokenRows(
      {
        entityType: 'customers:customer_entity',
        recordId: uppercaseUuid,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        doc: { display_name: 'Ada' },
        encryptedFields: new Set(),
        guardCiphertext: false,
      },
      keySet,
      3,
      fieldIds,
    )
    expect(normalizedRows.length).toBeGreaterThan(0)
    expect(normalizedRows.every((row) => row.entity_id === uppercaseUuid.toLowerCase())).toBe(true)

    const skippedNonUuid = buildCompactSearchTokenRows(
      {
        entityType: 'customers:customer_entity',
        recordId: 'legacy-slug-id',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        doc: { display_name: 'Ada' },
        encryptedFields: new Set(),
        guardCiphertext: false,
      },
      keySet,
      3,
      fieldIds,
    )
    expect(skippedNonUuid).toEqual([])
  })

  it('tags NormalizedSearchToken domain using encryptedFields and fails closed on null/undefined encryptedFields in compact writes (#11995)', async () => {
    const tagged = collectNormalizedSearchTokens({
      entityType: 'customers:customer_entity',
      recordId: RECORD_UUID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      doc: {
        display_name: 'Ada',
        primary_email: 'ada@example.com',
        'cf:privateCode': 'classified',
        'cf:public_note': 'visible',
      },
      encryptedFields: new Set(['primaryEmail', 'cf:private_code']),
      guardCiphertext: false,
    })

    expect(tagged.filter((t) => t.field === 'display_name').every((t) => t.domain === 'plaintext')).toBe(true)
    expect(tagged.filter((t) => t.field === 'primary_email').every((t) => t.domain === 'encrypted')).toBe(true)
    expect(tagged.filter((t) => t.field === 'cf:privateCode').length).toBeGreaterThan(0)
    expect(tagged.filter((t) => t.field === 'cf:privateCode').every((t) => t.domain === 'encrypted')).toBe(true)
    expect(tagged.filter((t) => t.field === 'cf:public_note').every((t) => t.domain === 'plaintext')).toBe(true)

    const keySet = await resolveSearchTokenWriteKeySet({ tenantId: null }, { env: process.env })
    const fieldIds = new Map<string, number>([['display_name', 7]])

    for (const missingEncryptedFields of [null, undefined] as const) {
      let caughtSync: unknown
      try {
        buildCompactSearchTokenRows(
          {
            entityType: 'customers:customer_entity',
            recordId: RECORD_UUID,
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            doc: { display_name: 'Ada' },
            encryptedFields: missingEncryptedFields,
            guardCiphertext: false,
          },
          keySet,
          3,
          fieldIds,
        )
      } catch (err) {
        caughtSync = err
      }
      expect(isEncryptionUnavailableError(caughtSync)).toBe(true)
      expect((caughtSync as Error).message).toBe('api.errors.serviceUnavailable')
    }

    // Compact/shadow write via replaceSearchTokensForRecord throws BEFORE any DELETE/INSERT or transaction.
    const deleteCalled = jest.fn()
    const insertCalled = jest.fn()
    const txCalled = jest.fn()
    const fakeDb = {
      deleteFrom: () => {
        deleteCalled()
        throw new Error('should never delete')
      },
      insertInto: () => {
        insertCalled()
        throw new Error('should never insert')
      },
      transaction: () => {
        txCalled()
        throw new Error('should never open tx')
      },
    } as any

    setSearchTokenStorageModeForTests('compact_v2')
    try {
      for (const missingEncryptedFields of [null, undefined] as const) {
        let caughtAsync: unknown
        try {
          await replaceSearchTokensForRecord(fakeDb, {
            entityType: 'customers:customer_entity',
            recordId: RECORD_UUID,
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            doc: { display_name: 'Sensitive PII' },
            encryptedFields: missingEncryptedFields,
            guardCiphertext: false,
          })
        } catch (err) {
          caughtAsync = err
        }
        expect(isEncryptionUnavailableError(caughtAsync)).toBe(true)
        expect(String((caughtAsync as Error).message)).not.toContain('Sensitive PII')
      }
      expect(deleteCalled).not.toHaveBeenCalled()
      expect(insertCalled).not.toHaveBeenCalled()
      expect(txCalled).not.toHaveBeenCalled()
    } finally {
      setSearchTokenStorageModeForTests(null)
    }

    // When TENANT_DATA_ENCRYPTION=false, undefined encryptedFields does NOT throw in buildCompactSearchTokenRows.
    process.env.TENANT_DATA_ENCRYPTION = 'false'
    const disabledRows = buildCompactSearchTokenRows(
      {
        entityType: 'customers:customer_entity',
        recordId: RECORD_UUID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        doc: { display_name: 'Ada' },
        guardCiphertext: false,
      },
      keySet,
      3,
      fieldIds,
    )
    expect(disabledRows.length).toBeGreaterThan(0)
  })

  it('acquires batch shadow advisory locks in a single hash-ordered SQL query and returns early on empty input', async () => {
    const executed: Array<{ sql: string; parameters: readonly unknown[] }> = []
    const fakeExecutor = {
      getExecutor: () => ({
        transformQuery: (node: unknown) => node,
        compileQuery: (node: any) => ({
          sql: (node.sqlFragments ?? []).join('?'),
          parameters: (node.parameters ?? []).map((param: any) =>
            param?.kind === 'RawNode' ? param.parameters?.[0]?.value : (param?.value ?? param),
          ),
        }),
        executeQuery: async (compiled: { sql: string; parameters: readonly unknown[] }) => {
          executed.push(compiled)
          return { rows: [] }
        },
      }),
    } as any

    await acquireSearchTokenShadowLocks(fakeExecutor, 'customers:customer_entity', [])
    expect(executed).toHaveLength(0)

    const uuidA = '33333333-3333-4333-8333-33333333333A'
    const uuidB = '44444444-4444-4444-8444-444444444444'
    await acquireSearchTokenShadowLocks(fakeExecutor, 'customers:customer_entity', [uuidA, uuidA.toLowerCase(), uuidB])

    expect(executed).toHaveLength(1)
    const normalizedSql = executed[0]!.sql.replace(/\s+/g, ' ').toLowerCase()
    expect(normalizedSql).toContain('select pg_advisory_xact_lock(k)')
    expect(normalizedSql).toContain('select distinct hashtextextended(lock_key, 0) as k')
    expect(normalizedSql).toContain('from unnest(?::text[]) as lock_key')
    expect(normalizedSql).toContain('order by 1 asc')
    expect(executed[0]!.parameters).toEqual([[
      `om:st:customers:customer_entity:${uuidA.toLowerCase()}`,
      `om:st:customers:customer_entity:${uuidB}`,
    ]])
  })

  it('propagates a sanitized EncryptionUnavailableError without leaking raw KMS secrets into indexer_error_logs', async () => {
    const prevMode = process.env.OM_ENCRYPTION_MODE
    process.env.OM_ENCRYPTION_MODE = 'vault'
    clearSearchTokenKeyCache()
    setSearchTokenStorageModeForTests('compact_v2')
    const sensitiveSecret = 'hvs.SUPER_SECRET_VAULT_TOKEN_99999'
    const insertedErrorRows: Array<Record<string, unknown>> = []
    const fakeDb = {
      insertInto: () => ({
        values: (row: Record<string, unknown>) => {
          insertedErrorRows.push(row)
          return { execute: async () => [] }
        },
      }),
    } as any

    try {
      let caught: unknown
      try {
        await replaceSearchTokensForRecord(fakeDb, {
          entityType: 'customers:customer_entity',
          recordId: RECORD_UUID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          doc: { display_name: 'Confidential Person' },
          encryptedFields: new Set(['display_name']),
          keyDeps: {
            kmsService: {
              isConfigured: () => true,
              getTenantDek: async () => {
                throw new Error(`Vault HTTP 503 auth header=${sensitiveSecret}`)
              },
            } as any,
          },
        })
      } catch (err) {
        caught = err
      }

      expect(isEncryptionUnavailableError(caught)).toBe(true)
      const errObj = caught as Error & { cause?: unknown }
      expect(errObj.message).toBe('api.errors.serviceUnavailable')
      expect(errObj.cause).toBeUndefined()
      expect(JSON.stringify(errObj)).not.toContain(sensitiveSecret)

      await recordIndexerError(
        { db: fakeDb },
        {
          source: 'query_index',
          handler: 'query_index.upsert.search_tokens',
          entityType: 'customers:customer_entity',
          recordId: RECORD_UUID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          error: caught,
        },
      )

      expect(insertedErrorRows).toHaveLength(1)
      expect(insertedErrorRows[0]?.payload).toBeNull()
      expect(insertedErrorRows[0]?.message).toBe('api.errors.serviceUnavailable')
      expect(String(insertedErrorRows[0]?.message ?? '')).not.toContain(sensitiveSecret)
      expect(String(insertedErrorRows[0]?.stack ?? '')).not.toContain(sensitiveSecret)
      expect(String(insertedErrorRows[0]?.message ?? '')).not.toContain('Confidential Person')
    } finally {
      setSearchTokenStorageModeForTests(null)
      clearSearchTokenKeyCache()
      if (prevMode === undefined) delete process.env.OM_ENCRYPTION_MODE
      else process.env.OM_ENCRYPTION_MODE = prevMode
    }
  })

  it('validates search-tokens CLI numeric flags and rejects --global combined with --tenant with exitCode 1', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    const previousExitCode = process.exitCode
    const byName = new Map(queryIndexCli.map((entry) => [entry.command, entry]))
    try {
      const invalidInvocations: Array<[string, string[]]> = [
        ['search-tokens:backfill', ['--partitions', '0']],
        ['search-tokens:backfill', ['--partitions', 'NaN']],
        ['search-tokens:backfill', ['--batch', '-10']],
        ['search-tokens:backfill', ['--entity', '']],
        ['search-tokens:swap', ['--lock-timeout-ms', '0']],
        ['search-tokens:swap', ['--lock-timeout-ms', 'abc']],
        ['search-tokens:swap', ['--retries', '-1']],
        ['search-tokens:rekey', ['--global', '--tenant', TENANT_ID]],
        ['search-tokens:rekey', ['--global', '--partitions', '0']],
        ['search-tokens:rekey', ['--global', '--batch', 'nope']],
      ]
      for (const [command, args] of invalidInvocations) {
        process.exitCode = undefined
        const cli = byName.get(command)
        expect(cli).toBeDefined()
        await cli!.run(args)
        expect(process.exitCode).toBe(1)
      }
    } finally {
      process.exitCode = previousExitCode
      errorSpy.mockRestore()
    }
  })
})
