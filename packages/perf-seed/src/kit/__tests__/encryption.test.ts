const encryptCustomFieldValueMock = jest.fn(async (value: unknown) => `cf-enc:${String(value)}`)
const resolveTenantEncryptionServiceMock = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/customFieldValues', () => ({
  encryptCustomFieldValue: (...args: unknown[]) => encryptCustomFieldValueMock(args[0]),
  resolveTenantEncryptionService: (...args: unknown[]) => resolveTenantEncryptionServiceMock(...args),
}))

import type { EntityManager } from '@mikro-orm/postgresql'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  createRowEncryptor,
  customFieldColumnForKind,
  customFieldColumnForValue,
  resolvePerfEncryptionService,
} from '../encryption'
import type { CustomFieldDefIndex, CustomFieldDraft, SeedScope, TableSchemaInfo } from '../types'

const SCOPE: SeedScope = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}

const ORIGINAL_ENCRYPTION = process.env.TENANT_DATA_ENCRYPTION

beforeEach(() => {
  encryptCustomFieldValueMock.mockReset()
  encryptCustomFieldValueMock.mockImplementation(async (value: unknown) => `cf-enc:${String(value)}`)
  resolveTenantEncryptionServiceMock.mockReset()
})

afterEach(() => {
  if (ORIGINAL_ENCRYPTION === undefined) delete process.env.TENANT_DATA_ENCRYPTION
  else process.env.TENANT_DATA_ENCRYPTION = ORIGINAL_ENCRYPTION
})

describe('perfSeed encryption', () => {
  it('passes rows through unchanged when tenant data encryption is disabled', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'false'
    const encryptor = createRowEncryptor({ service: null, scope: SCOPE })
    const rows = [
      { id: '1', tenant_id: SCOPE.tenantId, organization_id: SCOPE.organizationId, comments: 'plain' },
    ]
    await expect(encryptor.encryptRows('sales:sales_order', 'sales_orders', rows)).resolves.toBe(rows)
  })

  it('fails closed when encryption is enabled and service is missing or KMS is unhealthy', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const row = {
      id: '1',
      tenant_id: SCOPE.tenantId,
      organization_id: SCOPE.organizationId,
      display_name: 'Acme Corp',
    }

    await expect(
      createRowEncryptor({ service: null, scope: SCOPE }).encryptRows(
        'customers:customer_entity',
        'customer_entities',
        [row],
      ),
    ).rejects.toThrow(/TenantDataEncryptionService is unavailable/)

    // Unhealthy KMS (isEnabled() === false) MUST still call encryptEntityPayload so unavailable policy runs
    const unhealthyService = {
      isEnabled: () => false,
      getEncryptedFieldNames: jest.fn().mockResolvedValue(['display_name']),
      encryptEntityPayload: jest.fn().mockRejectedValue(new Error('KMS unavailable (reject)')),
    } as unknown as TenantDataEncryptionService

    await expect(
      createRowEncryptor({ service: unhealthyService, scope: SCOPE }).encryptRows(
        'customers:customer_entity',
        'customer_entities',
        [row],
      ),
    ).rejects.toThrow('KMS unavailable (reject)')
    expect(unhealthyService.encryptEntityPayload).toHaveBeenCalledTimes(1)
  })

  it('fast-paths entities with zero encrypted fields and refreshes policy between batches', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const encryptEntityPayload = jest.fn().mockImplementation(async (_entityId, payload) => ({
      ...payload,
      comments: `enc:${String(payload.comments)}`,
    }))
    const getEncryptedFieldNames = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(['comments'])
    const service = { encryptEntityPayload, getEncryptedFieldNames } as unknown as TenantDataEncryptionService
    const fork1 = { id: 'fork-1' } as unknown as EntityManager
    const fork2 = { id: 'fork-2' } as unknown as EntityManager
    const rootEm = {
      fork: jest.fn().mockReturnValueOnce(fork1).mockReturnValueOnce(fork2),
    } as unknown as EntityManager

    const encryptor = createRowEncryptor({ service, em: rootEm, scope: SCOPE })
    const batch1 = [
      { id: '1', tenant_id: SCOPE.tenantId, organization_id: SCOPE.organizationId, comments: 'plain-1' },
      { id: '2', tenant_id: SCOPE.tenantId, organization_id: SCOPE.organizationId, comments: 'plain-2' },
    ]
    const result1 = await encryptor.encryptRows('sales:sales_order_line', 'sales_order_lines', batch1)
    expect(result1).toBe(batch1)
    expect(rootEm.fork).toHaveBeenCalledTimes(1)
    expect(getEncryptedFieldNames).toHaveBeenCalledTimes(1)
    expect(getEncryptedFieldNames).toHaveBeenNthCalledWith(
      1,
      'sales:sales_order_line',
      SCOPE.tenantId,
      SCOPE.organizationId,
      { ignoreRuntimeHealth: true, em: fork1 },
    )
    expect(encryptEntityPayload).not.toHaveBeenCalled()

    const batch2 = [
      { id: '3', tenant_id: SCOPE.tenantId, organization_id: SCOPE.organizationId, comments: 'secret-3' },
      { id: '4', tenant_id: SCOPE.tenantId, organization_id: SCOPE.organizationId, comments: 'secret-4' },
    ]
    const result2 = await encryptor.encryptRows('sales:sales_order_line', 'sales_order_lines', batch2)
    expect(rootEm.fork).toHaveBeenCalledTimes(2)
    expect(getEncryptedFieldNames).toHaveBeenCalledTimes(2)
    expect(getEncryptedFieldNames).toHaveBeenNthCalledWith(
      2,
      'sales:sales_order_line',
      SCOPE.tenantId,
      SCOPE.organizationId,
      { ignoreRuntimeHealth: true, em: fork2 },
    )
    expect(encryptEntityPayload).toHaveBeenCalledTimes(2)
    expect(encryptEntityPayload).toHaveBeenNthCalledWith(
      1,
      'sales:sales_order_line',
      batch2[0],
      SCOPE.tenantId,
      SCOPE.organizationId,
      { em: fork2 },
    )
    expect(encryptEntityPayload).toHaveBeenNthCalledWith(
      2,
      'sales:sales_order_line',
      batch2[1],
      SCOPE.tenantId,
      SCOPE.organizationId,
      { em: fork2 },
    )
    expect(result2[0].comments).toBe('enc:secret-3')
    expect(result2[1].comments).toBe('enc:secret-4')
  })

  it('JSON-encodes encrypted jsonb/json columns from schema or fallback without double-encoding plaintext jsonb', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const service = {
      getEncryptedFieldNames: jest.fn().mockResolvedValue(['customer_snapshot', 'comments']),
      encryptEntityPayload: jest.fn().mockImplementation(async (_entityId, payload) => ({
        ...payload,
        customer_snapshot: 'iv1:cipher1:tag1:v1',
        comments: 'iv2:cipher2:tag2:v1',
        primaryEmailHash: 'hash:ignored',
      })),
    } as unknown as TenantDataEncryptionService

    const schema: TableSchemaInfo = {
      columns: new Map([
        ['sales_orders', new Set(['id', 'tenant_id', 'organization_id', 'customer_snapshot', 'tax_info', 'comments'])],
      ]),
      jsonbColumns: new Map([['sales_orders', new Set(['customer_snapshot', 'tax_info'])]]),
      softDeleteTables: new Set(['sales_orders']),
    }

    const encryptor = createRowEncryptor({ service, scope: SCOPE, schema })
    const [encrypted] = await encryptor.encryptRows('sales:sales_order', 'sales_orders', [
      {
        id: 'ord-1',
        tenant_id: SCOPE.tenantId,
        organization_id: SCOPE.organizationId,
        customer_snapshot: '{"displayName":"Northwind"}',
        tax_info: '{"rate":23}',
        comments: 'secret note',
      },
    ])

    expect(encrypted.customer_snapshot).toBe('"iv1:cipher1:tag1:v1"')
    expect(JSON.parse(String(encrypted.customer_snapshot))).toBe('iv1:cipher1:tag1:v1')
    expect(encrypted.tax_info).toBe('{"rate":23}')
    expect(encrypted.comments).toBe('iv2:cipher2:tag2:v1')
    expect(encrypted).not.toHaveProperty('primary_email_hash')
    expect(encryptor.droppedColumns()).toEqual(['sales_orders.primary_email_hash'])

    // Static fallback works when schema has no entry for the table
    const fallbackEncryptor = createRowEncryptor({
      service,
      scope: SCOPE,
      fallbackJsonbColumns: { sales_quotes: new Set(['customer_snapshot']) },
    })
    const [quoteRow] = await fallbackEncryptor.encryptRows('sales:sales_quote', 'sales_quotes', [
      {
        id: 'q-1',
        tenant_id: SCOPE.tenantId,
        organization_id: SCOPE.organizationId,
        customer_snapshot: '{"displayName":"Fallback"}',
        comments: 'quote note',
      },
    ])
    expect(quoteRow.customer_snapshot).toBe('"iv1:cipher1:tag1:v1"')
    expect(quoteRow.comments).toBe('iv2:cipher2:tag2:v1')
  })

  it('refuses plaintext writes when encryptEntityPayload leaves a mapped field unsealed', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const service = {
      getEncryptedFieldNames: jest.fn().mockResolvedValue(['customer_snapshot']),
      encryptEntityPayload: jest.fn().mockImplementation(async (_entityId, payload) => ({ ...payload })),
    } as unknown as TenantDataEncryptionService

    const encryptor = createRowEncryptor({
      service,
      scope: SCOPE,
      fallbackJsonbColumns: { sales_orders: new Set(['customer_snapshot']) },
    })

    await expect(
      encryptor.encryptRows('sales:sales_order', 'sales_orders', [
        {
          id: 'ord-1',
          tenant_id: SCOPE.tenantId,
          organization_id: SCOPE.organizationId,
          customer_snapshot: '{"displayName":"Plaintext"}',
        },
      ]),
    ).rejects.toThrow(/did not seal sales_orders\.customer_snapshot/)
  })

  it('supports lazy injected loadDefinitions and custom encryptValue/buildRows hooks for custom fields', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const service = { isEnabled: () => true } as unknown as TenantDataEncryptionService
    const defs: CustomFieldDefIndex = new Map([
      [
        'customers:customer_person_profile',
        new Map([
          ['buying_role', { kind: 'select', encrypted: true }],
          ['newsletter_opt_in', { kind: 'boolean', encrypted: false }],
        ]),
      ],
      ['customers:customer_deal', new Map([['estimated_seats', { kind: 'integer', encrypted: false }]])],
    ])
    const loadDefinitions = jest.fn(async () => defs)

    const encryptor = createRowEncryptor({
      service,
      scope: SCOPE,
      customFields: {
        loadDefinitions,
        rowId: (draft) => `${draft.recordId}:${draft.fieldKey}`,
        createdAt: new Date('2026-12-23T00:00:00.000Z'),
      },
    })

    const drafts: CustomFieldDraft[] = [
      { entityId: 'customers:customer_person_profile', recordId: 'p1', fieldKey: 'buying_role', value: 'champion' },
      { entityId: 'customers:customer_person_profile', recordId: 'p1', fieldKey: 'newsletter_opt_in', value: true },
      { entityId: 'customers:customer_deal', recordId: 'd1', fieldKey: 'estimated_seats', value: 42 },
      { entityId: 'customers:customer_deal', recordId: 'd1', fieldKey: 'undeclared', value: 1.5 },
    ]

    const rows = await encryptor.buildCustomFieldRows(drafts)
    expect(loadDefinitions).toHaveBeenCalledTimes(1)
    expect(encryptCustomFieldValueMock).toHaveBeenCalledTimes(1)
    expect(rows[0]).toMatchObject({
      id: 'p1:buying_role',
      value_text: 'cf-enc:champion',
      tenant_id: SCOPE.tenantId,
      organization_id: SCOPE.organizationId,
    })
    expect(rows[1]).toMatchObject({ value_bool: true, value_text: null })
    expect(rows[2]).toMatchObject({ value_int: 42 })
    expect(rows[3]).toMatchObject({ value_float: 1.5 })

    // Second call hits the definition cache without re-invoking loadDefinitions
    await encryptor.buildCustomFieldRows([drafts[0]])
    expect(loadDefinitions).toHaveBeenCalledTimes(1)

    // Custom encryptValue hook that leaves plaintext unsealed fails closed
    const badEncryptor = createRowEncryptor({
      service,
      scope: SCOPE,
      customFields: {
        definitions: defs,
        rowId: (draft) => draft.recordId,
        createdAt: new Date('2026-12-23T00:00:00.000Z'),
        encryptValue: async ({ draft }) => draft.value,
      },
    })
    await expect(badEncryptor.buildCustomFieldRows([drafts[0]])).rejects.toThrow(/did not seal generated custom field/)

    // Custom buildRows hook receives resolveDefinition
    const customBuilder = createRowEncryptor({
      service,
      scope: SCOPE,
      customFields: {
        definitions: defs,
        rowId: (draft) => draft.recordId,
        createdAt: new Date('2026-12-23T00:00:00.000Z'),
        buildRows: async (incoming, ctx) => {
          const def = await ctx.resolveDefinition(incoming[0].entityId, incoming[0].fieldKey)
          return [{ id: 'custom-1', encrypted: Boolean(def?.encrypted) }]
        },
      },
    })
    await expect(customBuilder.buildCustomFieldRows([drafts[0]])).resolves.toEqual([
      { id: 'custom-1', encrypted: true },
    ])
  })

  it('maps custom field kinds/values and resolves encryption service from container or em fallback', () => {
    expect(customFieldColumnForKind('multiline')).toBe('value_multiline')
    expect(customFieldColumnForKind('integer')).toBe('value_int')
    expect(customFieldColumnForKind('float')).toBe('value_float')
    expect(customFieldColumnForKind('boolean')).toBe('value_bool')
    expect(customFieldColumnForKind('text')).toBe('value_text')

    expect(customFieldColumnForValue(true)).toBe('value_bool')
    expect(customFieldColumnForValue(7)).toBe('value_int')
    expect(customFieldColumnForValue(3.14)).toBe('value_float')
    expect(customFieldColumnForValue('abc')).toBe('value_text')

    const serviceA = { id: 'container-service' } as unknown as TenantDataEncryptionService
    const serviceB = { id: 'em-service' } as unknown as TenantDataEncryptionService
    const em = {} as EntityManager
    resolveTenantEncryptionServiceMock.mockReturnValue(serviceB)

    expect(
      resolvePerfEncryptionService(
        { hasRegistration: () => true, resolve: () => serviceA },
        em,
      ),
    ).toBe(serviceA)
    expect(
      resolvePerfEncryptionService(
        { hasRegistration: () => false, resolve: () => null },
        em,
      ),
    ).toBe(serviceB)

    const reported: Array<{ error: unknown; context?: { module?: string; code?: string } }> = []
    const unregister = registerTelemetryErrorReporter((error, context) => {
      reported.push({ error, context })
    })
    try {
      const containerError = new Error('DI resolution failed')
      expect(
        resolvePerfEncryptionService(
          {
            hasRegistration: () => true,
            resolve: () => {
              throw containerError
            },
          },
          em,
        ),
      ).toBe(serviceB)
      expect(reported).toHaveLength(1)
      expect(reported[0]).toMatchObject({
        error: containerError,
        context: { module: 'shared', code: 'shared.perf_seed_encryption_resolve_failed' },
      })
    } finally {
      unregister()
    }
  })
})
