import {
  collectPrivacyDeclarations,
  extractLookupIdentifiers,
  getLookupValuesByKind,
  getPrivacyDeclarations,
  normalizePrivacyIdentifier,
  normalizePrivacyIdentifierValue,
  privacyErasePendingSchema,
  privacyRequestSchema,
  resolveEffectiveEraseMode,
  validatePrivacyDeclaration,
  type PrivacyModuleDeclaration,
} from '../privacy'

describe('privacy module contract', () => {
  describe('normalizePrivacyIdentifierValue', () => {
    it('normalizes email by trimming and lowercasing', () => {
      expect(normalizePrivacyIdentifierValue('  Jane.Doe@Example.COM  ', 'email')).toBe('jane.doe@example.com')
    })

    it('normalizes phone_e164 by preserving leading + or converting 00 prefix', () => {
      expect(normalizePrivacyIdentifierValue(' +48 (600) 123-456 ', 'phone_e164')).toBe('+48600123456')
      expect(normalizePrivacyIdentifierValue('0048 600-123-456', 'phone_e164')).toBe('+48600123456')
      expect(normalizePrivacyIdentifierValue('600 123 456', 'phone_e164')).toBe('600123456')
    })

    it('normalizes upper_alnum by stripping separators and uppercasing', () => {
      expect(normalizePrivacyIdentifierValue(' pl-123 456/ab ', 'upper_alnum')).toBe('PL123456AB')
    })

    it('normalizes trim by trimming whitespace only', () => {
      expect(normalizePrivacyIdentifierValue('  user-123  ', 'trim')).toBe('user-123')
    })
  })

  describe('extractLookupIdentifiers', () => {
    it('unifies emails, phones and typed identifiers while normalizing and deduplicating', () => {
      const identifiers = extractLookupIdentifiers({
        emails: ['Jane@Example.com'],
        phones: ['+48 600-123-456'],
        identifiers: [
          { kind: 'email', value: 'jane@example.com' },
          { kind: 'national_id', value: ' 900101-12345 ' },
          { kind: 'sales.customer_number', value: ' cust-42 ' },
        ],
      })
      expect(identifiers).toEqual([
        { kind: 'email', value: 'jane@example.com' },
        { kind: 'phone', value: '+48600123456' },
        { kind: 'national_id', value: '90010112345' },
        { kind: 'sales.customer_number', value: 'cust-42' },
      ])
    })

    it('respects custom normalize modes for module-declared kinds', () => {
      const modes = new Map([['sales.customer_number', 'upper_alnum' as const]])
      expect(
        normalizePrivacyIdentifier({ kind: 'sales.customer_number', value: 'cust-42' }, modes),
      ).toEqual({ kind: 'sales.customer_number', value: 'CUST42' })
      expect(
        getLookupValuesByKind({ identifiers: [{ kind: 'sales.customer_number', value: 'cust-42' }] }, 'sales.customer_number', modes),
      ).toEqual(['CUST42'])
    })
  })

  describe('privacyRequestSchema', () => {
    const tenantId = '00000000-0000-4000-8000-000000000001'

    it('rejects requests without subject or lookup values', () => {
      expect(privacyRequestSchema.safeParse({ scope: { tenantId }, lookup: {} }).success).toBe(false)
    })

    it('accepts requests with subject or non-empty identifiers', () => {
      expect(
        privacyRequestSchema.safeParse({
          scope: { tenantId },
          subject: { kind: 'customers:person', id: 'p1' },
          lookup: {},
        }).success,
      ).toBe(true)
      expect(
        privacyRequestSchema.safeParse({
          scope: { tenantId },
          lookup: { identifiers: [{ kind: 'national_id', value: '90010112345' }] },
        }).success,
      ).toBe(true)
    })
  })

  describe('validatePrivacyDeclaration and collectPrivacyDeclarations', () => {
    const validAuth: PrivacyModuleDeclaration = {
      dataClasses: [
        {
          id: 'auth.users',
          subjectKinds: ['auth:user'],
          tables: ['users', 'sessions'],
          handler: 'authPrivacyHandler',
          eraseMode: 'delete',
          identifierKinds: ['email', 'user_id'],
        },
      ],
      exemptTables: {
        roles: { reason: 'Role configuration; no personal data' },
      },
    }

    it('accepts a valid module declaration', () => {
      expect(validatePrivacyDeclaration('auth', validAuth)).toEqual(validAuth)
    })

    it('rejects wrong module prefix on class id', () => {
      expect(() =>
        validatePrivacyDeclaration('auth', {
          dataClasses: [
            {
              id: 'customers.users',
              subjectKinds: ['auth:user'],
              tables: ['users'],
              handler: 'authPrivacyHandler',
              eraseMode: 'delete',
            },
          ],
        }),
      ).toThrow(/must be prefixed/)
    })

    it('rejects empty tables list and empty exempt reason', () => {
      expect(() =>
        validatePrivacyDeclaration('auth', {
          dataClasses: [
            {
              id: 'auth.users',
              subjectKinds: ['auth:user'],
              tables: [],
              handler: 'authPrivacyHandler',
              eraseMode: 'delete',
            },
          ],
        }),
      ).toThrow(/Invalid declaration/)

      expect(() =>
        validatePrivacyDeclaration('auth', {
          dataClasses: [],
          exemptTables: { roles: { reason: '   ' } },
        }),
      ).toThrow(/Invalid declaration/)
    })

    it('rejects table both claimed and exempt', () => {
      expect(() =>
        validatePrivacyDeclaration('auth', {
          ...validAuth,
          exemptTables: { users: { reason: 'conflict' } },
        }),
      ).toThrow(/both exempt and claimed/)
    })

    it('rejects duplicate class id or double-claimed table across modules', () => {
      expect(() =>
        collectPrivacyDeclarations([
          { moduleId: 'auth', declaration: validAuth },
          {
            moduleId: 'other',
            declaration: {
              dataClasses: [
                {
                  id: 'other.users',
                  subjectKinds: ['auth:user'],
                  tables: ['users'],
                  handler: 'otherHandler',
                  eraseMode: 'delete',
                },
              ],
            },
          },
        ]),
      ).toThrow(/claimed twice/)
    })

    it('collects declarations from module objects via getPrivacyDeclarations', () => {
      const collected = getPrivacyDeclarations([
        { id: 'auth', privacy: validAuth },
        { id: 'catalog' },
      ])
      expect(collected).toHaveLength(1)
      expect(collected[0].moduleId).toBe('auth')
    })

    it('accepts derived-store-only post_erase declarations with empty tables', () => {
      const searchDecl: PrivacyModuleDeclaration = {
        dataClasses: [
          {
            id: 'search.indexes',
            subjectKinds: [],
            tables: [],
            handler: 'searchPrivacyHandler',
            eraseMode: 'delete',
            erasePhase: 'post_erase',
            eraseOrder: 50,
            supportedEraseModes: ['anonymize', 'hard_delete'],
            capabilities: ['post_erase'],
            derivedStores: ['meilisearch', 'vector_index', 'search_tokens'],
          },
        ],
      }
      expect(validatePrivacyDeclaration('search', searchDecl)).toEqual(searchDecl)
    })

    it('rejects post_erase class whose explicit capabilities omit post_erase', () => {
      expect(() =>
        validatePrivacyDeclaration('search', {
          dataClasses: [
            {
              id: 'search.indexes',
              subjectKinds: [],
              tables: [],
              handler: 'searchPrivacyHandler',
              eraseMode: 'delete',
              erasePhase: 'post_erase',
              capabilities: ['export'],
              derivedStores: ['meilisearch'],
            },
          ],
        }),
      ).toThrow(/post_erase/)
    })
  })

  describe('resolveEffectiveEraseMode', () => {
    it('prefers explicit mode over deprecated prefer and defaultMode', () => {
      expect(resolveEffectiveEraseMode({ dryRun: false, mode: 'hard_delete', prefer: 'anonymize' }, 'anonymize')).toBe('hard_delete')
      expect(resolveEffectiveEraseMode({ dryRun: false, mode: 'anonymize', prefer: 'delete' }, 'delete')).toBe('anonymize')
    })

    it('bridges deprecated prefer values and falls back to defaultMode', () => {
      expect(resolveEffectiveEraseMode({ dryRun: true, prefer: 'delete' }, 'anonymize')).toBe('hard_delete')
      expect(resolveEffectiveEraseMode({ dryRun: true, prefer: 'anonymize' }, 'delete')).toBe('anonymize')
      expect(resolveEffectiveEraseMode({ dryRun: true }, 'delete')).toBe('hard_delete')
      expect(resolveEffectiveEraseMode({ dryRun: true }, 'anonymize')).toBe('anonymize')
    })
  })

  describe('privacyErasePendingSchema', () => {
    it('validates bounded pending refs with explicit nullable organizationId', () => {
      const orgId = '00000000-0000-4000-8000-000000000002'
      expect(
        privacyErasePendingSchema.safeParse({
          refs: [
            { entityType: 'customers:customer_entity', recordId: 'rec-1', organizationId: orgId },
            { entityType: 'auth:user', recordId: 'usr-1', organizationId: null },
          ],
          fileIds: ['file-1'],
          cursor: 'batch:2',
        }).success,
      ).toBe(true)

      expect(
        privacyErasePendingSchema.safeParse({
          refs: [{ entityType: 'customers:customer_entity', recordId: 'rec-1' }],
        }).success,
      ).toBe(false)
    })
  })
})

describe('retention and tenant purge declarations', () => {
  const declaration = {
    dataClasses: [],
    operationalRetention: [{ key: 'records:prune', name: 'Prune records', tables: ['records'] }],
    tenantPurge: {
      records: {
        kind: 'discriminator_scope',
        discriminatorColumn: 'scope_type',
        discriminatorValue: 'tenant',
        tenantColumn: 'scope_id',
        extraParentLinks: [{ column: 'parent_id', parentTable: 'parent_records', parentColumn: 'id' }],
      },
    },
  }

  it('preserves valid schedule and purge metadata', () => {
    expect(validatePrivacyDeclaration('records', declaration)).toEqual(declaration)
  })

  it('rejects schedule keys outside the module namespace', () => {
    expect(() => validatePrivacyDeclaration('other', declaration)).toThrow('must start with "other:"')
  })

  it('rejects schedule key collisions across declaration entries', () => {
    const entry = { moduleId: 'records', declaration }
    expect(() => collectPrivacyDeclarations([entry, entry])).toThrow('Duplicate retention schedule key')
  })

  it.each([
    { kind: 'parent_links', links: [] },
    { kind: 'nullable_tenant_fallback', links: [{ column: 'invalid-name', parentTable: 'parents', parentColumn: 'id' }] },
    { kind: 'discriminator_scope', discriminatorColumn: 'scope_type', discriminatorValue: '', tenantColumn: 'scope_id' },
    { kind: 'global', reason: ' ' },
  ])('rejects malformed tenant purge metadata %j', (rule) => {
    expect(() => validatePrivacyDeclaration('records', { dataClasses: [], tenantPurge: { records: rule } }))
      .toThrow('tenantPurge.records')
  })

  it('validates retentionInstallationDefault only when retentionSetting is declared', () => {
    const valid = validatePrivacyDeclaration('records', {
      dataClasses: [
        {
          id: 'records.entries',
          subjectKinds: [],
          tables: ['records'],
          handler: 'recordsPrivacyHandler',
          eraseMode: 'anonymize',
          capabilities: ['retention'],
          retentionSetting: 'records.retention.entryDays',
          retentionMinDays: 90,
          retentionRecommendedDays: 365,
          retentionInstallationDefault: {
            envVar: 'OM_RECORDS_ENTRIES_RETENTION_DAYS',
            defaultDays: 365,
          },
        },
      ],
    })
    expect(valid.dataClasses[0].retentionInstallationDefault).toEqual({
      envVar: 'OM_RECORDS_ENTRIES_RETENTION_DAYS',
      defaultDays: 365,
    })

    expect(() =>
      validatePrivacyDeclaration('records', {
        dataClasses: [
          {
            id: 'records.entries',
            subjectKinds: [],
            tables: ['records'],
            handler: 'recordsPrivacyHandler',
            eraseMode: 'anonymize',
            retentionInstallationDefault: {
              envVar: 'OM_RECORDS_ENTRIES_RETENTION_DAYS',
              defaultDays: 365,
            },
          },
        ],
      }),
    ).toThrow('retentionInstallationDefault')

    expect(() =>
      validatePrivacyDeclaration('records', {
        dataClasses: [
          {
            id: 'records.entries',
            subjectKinds: [],
            tables: ['records'],
            handler: 'recordsPrivacyHandler',
            eraseMode: 'anonymize',
            capabilities: ['retention'],
            retentionSetting: 'records.retention.entryDays',
            retentionInstallationDefault: {
              envVar: 'OM_RECORDS_ENTRIES_RETENTION_DAYS',
              defaultDays: 0,
            },
          },
        ],
      }),
    ).toThrow('retentionInstallationDefault')
  })
})
