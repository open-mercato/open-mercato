import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import {
  CREDIT_LIMIT_EXCEEDED_AUDIT_BODY_KEY,
  CREDIT_LIMIT_EXCEEDED_AUDIT_BODY_WITH_CUSTOMER_KEY,
  CREDIT_LIMIT_EXCEEDED_BODY_WITH_CUSTOMER_KEY,
  createCreditLimitExceededNotification,
  type CreditLimitExceededNotificationInput,
} from '../creditNotifications'
import { CUSTOMER_ENTITY_ID } from '../creditIdentity'
import deLocale from '../../i18n/de.json'
import enLocale from '../../i18n/en.json'
import esLocale from '../../i18n/es.json'
import koLocale from '../../i18n/ko.json'
import plLocale from '../../i18n/pl.json'

const mockCreateBatch = jest.fn()
const mockCreateForFeature = jest.fn()
const mockEnabledModules = new Set(['notifications', 'customers'])

jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  isModuleEnabled: (moduleId: string) => mockEnabledModules.has(moduleId),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const CUSTOMER_ID = '33333333-3333-4333-8333-333333333333'
const ACCOUNT_ID = '44444444-4444-4444-8444-444444444444'
const MANAGER_ID = '55555555-5555-4555-8555-555555555555'
const CHECKOUT_ID = '66666666-6666-4666-8666-666666666666'
const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }
const container = { resolve: jest.fn() }

const refusal: CreditLimitExceededNotificationInput = {
  reason: 'refused',
  creditAccountId: ACCOUNT_ID,
  customerId: CUSTOMER_ID,
  currencyCode: 'EUR',
  requestedAmount: { amount: '179.9982', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
  exposure: { amount: '9800.00', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
  creditLimit: { amount: '10000.00', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
  sourceType: 'checkout',
  sourceId: CHECKOUT_ID,
}

const audit: CreditLimitExceededNotificationInput = {
  reason: 'audit',
  creditAccountId: ACCOUNT_ID,
  customerId: CUSTOMER_ID,
  currencyCode: 'EUR',
  exposure: { amount: '10250.00', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
  creditLimit: { amount: '10000.00', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
}

type Rows = {
  kind?: Array<{ kind: string | null; display_name?: string | null }>
  manager?: Array<{ user_id: string | null }>
}

function emWith(rows: Rows) {
  const execute = jest.fn(async (sql: string, _params: unknown[]) => {
    if (sql.includes('from customer_entity_roles')) return rows.manager ?? []
    if (sql.includes('from customer_entities')) return rows.kind ?? []
    if (sql.includes('from encryption_maps')) return []
    throw new Error(`[internal] unexpected query ${sql}`)
  })
  return { em: { execute } as unknown as EntityManager, execute }
}

const companyHref = `/backend/customers/companies-v2/${CUSTOMER_ID}?tab=customer_groups.injection.credit-panel`
const personHref = `/backend/customers/people-v2/${CUSTOMER_ID}?tab=customer_groups.injection.credit-panel`

describe('createCreditLimitExceededNotification', () => {
  const dekKey = Buffer.alloc(32, 5).toString('base64')
  const originalEncryptionToggle = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.TENANT_DATA_ENCRYPTION
    mockEnabledModules.clear()
    mockEnabledModules.add('notifications')
    mockEnabledModules.add('customers')
    container.resolve.mockImplementation((name: string) => {
      if (name === 'notificationService') {
        return { createBatch: mockCreateBatch, createForFeature: mockCreateForFeature }
      }
      return undefined
    })
  })

  afterAll(() => {
    if (originalEncryptionToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalEncryptionToggle
  })

  test('notifies only the account manager, with customer display name, linked to the company Credit tab, one card per account', async () => {
    const { em } = emWith({
      kind: [{ kind: 'company', display_name: 'Acme Industrial Ltd' }],
      manager: [{ user_id: MANAGER_ID }],
    })

    await createCreditLimitExceededNotification(container, em, scope, refusal)

    expect(mockCreateBatch).toHaveBeenCalledTimes(1)
    const [input, ctx, options] = mockCreateBatch.mock.calls[0]
    expect(input).toMatchObject({
      type: 'customer_groups.credit.limit_exceeded',
      recipientUserIds: [MANAGER_ID],
      bodyKey: CREDIT_LIMIT_EXCEEDED_BODY_WITH_CUSTOMER_KEY,
      body: CREDIT_LIMIT_EXCEEDED_BODY_WITH_CUSTOMER_KEY,
      bodyVariables: {
        customerName: 'Acme Industrial Ltd',
        requestedAmount: '179.9982',
        exposure: '9800.00',
        creditLimit: '10000.00',
        currencyCode: 'EUR',
      },
      sourceEntityType: 'customer_groups:credit_account',
      sourceEntityId: ACCOUNT_ID,
      linkHref: companyHref,
      groupKey: `customer_groups.credit.limit_exceeded:${ACCOUNT_ID}`,
    })
    expect(ctx).toBe(scope)
    expect(options).toBeUndefined()
    expect(mockCreateForFeature).not.toHaveBeenCalled()
  })

  test('falls back to the unnamed refusal body when customer display_name is absent', async () => {
    const { em } = emWith({ kind: [{ kind: 'company' }], manager: [{ user_id: MANAGER_ID }] })

    await createCreditLimitExceededNotification(container, em, scope, refusal)

    expect(mockCreateBatch).toHaveBeenCalledTimes(1)
    const [input] = mockCreateBatch.mock.calls[0]
    expect(input).toMatchObject({
      bodyKey: 'customer_groups.notifications.creditLimitExceeded.body',
      bodyVariables: { requestedAmount: '179.9982', exposure: '9800.00', creditLimit: '10000.00', currencyCode: 'EUR' },
      linkHref: companyHref,
    })
    expect(input.bodyVariables).not.toHaveProperty('customerName')
  })

  test('falls back to credit managers of the organization without an account manager', async () => {
    const { em } = emWith({ kind: [{ kind: 'company', display_name: 'Beta GmbH' }], manager: [] })

    await createCreditLimitExceededNotification(container, em, scope, refusal)

    expect(mockCreateForFeature).toHaveBeenCalledWith(expect.objectContaining({
      type: 'customer_groups.credit.limit_exceeded',
      requiredFeature: 'customer_groups.credit.manage',
      restrictRecipientsToOrganization: true,
      bodyKey: CREDIT_LIMIT_EXCEEDED_BODY_WITH_CUSTOMER_KEY,
      bodyVariables: expect.objectContaining({ customerName: 'Beta GmbH' }),
      linkHref: companyHref,
      groupKey: `customer_groups.credit.limit_exceeded:${ACCOUNT_ID}`,
    }), scope)
    expect(mockCreateBatch).not.toHaveBeenCalled()
  })

  test('links a person-held account to the person Credit tab with their display name', async () => {
    const { em } = emWith({ kind: [{ kind: 'person', display_name: 'Jane Doe' }] })

    await createCreditLimitExceededNotification(container, em, scope, refusal)

    expect(mockCreateForFeature).toHaveBeenCalledWith(expect.objectContaining({
      linkHref: personHref,
      bodyKey: CREDIT_LIMIT_EXCEEDED_BODY_WITH_CUSTOMER_KEY,
      bodyVariables: expect.objectContaining({ customerName: 'Jane Doe' }),
    }), scope)
  })

  test('sends no link and uses unnamed body for a missing or deleted customer', async () => {
    const { em } = emWith({ kind: [] })

    await createCreditLimitExceededNotification(container, em, scope, refusal)

    const [input] = mockCreateForFeature.mock.calls[0]
    expect(input.linkHref).toBeUndefined()
    expect(input.bodyKey).toBe('customer_groups.notifications.creditLimitExceeded.body')
    expect(input.bodyVariables).not.toHaveProperty('customerName')
  })

  test('sends no link, uses unnamed body, and reads no customer row when customers is disabled', async () => {
    mockEnabledModules.delete('customers')
    const { em, execute } = emWith({ kind: [{ kind: 'company', display_name: 'Acme' }], manager: [{ user_id: MANAGER_ID }] })

    await createCreditLimitExceededNotification(container, em, scope, refusal)

    expect(execute).not.toHaveBeenCalled()
    const [input] = mockCreateForFeature.mock.calls[0]
    expect(input.linkHref).toBeUndefined()
    expect(input.bodyKey).toBe('customer_groups.notifications.creditLimitExceeded.body')
    expect(input.bodyVariables).not.toHaveProperty('customerName')
    expect(mockCreateBatch).not.toHaveBeenCalled()
  })

  test('renders the audit finding with customerName and auditBodyWithCustomer when display_name is available', async () => {
    const { em } = emWith({
      kind: [{ kind: 'company', display_name: 'Nordic Freight Sp. z o.o.' }],
      manager: [{ user_id: MANAGER_ID }],
    })

    await createCreditLimitExceededNotification(container, em, scope, audit)

    const [input] = mockCreateBatch.mock.calls[0]
    expect(input.bodyKey).toBe(CREDIT_LIMIT_EXCEEDED_AUDIT_BODY_WITH_CUSTOMER_KEY)
    expect(input.body).toBe(CREDIT_LIMIT_EXCEEDED_AUDIT_BODY_WITH_CUSTOMER_KEY)
    expect(input.titleKey).toBe('customer_groups.notifications.creditLimitExceeded.title')
    expect(input.bodyVariables).toEqual({
      customerName: 'Nordic Freight Sp. z o.o.',
      exposure: '10250.00',
      creditLimit: '10000.00',
      currencyCode: 'EUR',
    })
    expect(input.groupKey).toBe(`customer_groups.credit.limit_exceeded:${ACCOUNT_ID}`)
  })

  test('renders the audit finding with the unnamed audit body when display_name is absent', async () => {
    const { em } = emWith({ kind: [{ kind: 'company' }], manager: [{ user_id: MANAGER_ID }] })

    await createCreditLimitExceededNotification(container, em, scope, audit)

    const [input] = mockCreateBatch.mock.calls[0]
    expect(input.bodyKey).toBe(CREDIT_LIMIT_EXCEEDED_AUDIT_BODY_KEY)
    expect(input.body).toBe(CREDIT_LIMIT_EXCEEDED_AUDIT_BODY_KEY)
    expect(input.titleKey).toBe('customer_groups.notifications.creditLimitExceeded.title')
    expect(input.bodyVariables).toEqual({ exposure: '10250.00', creditLimit: '10000.00', currencyCode: 'EUR' })
    expect(input.groupKey).toBe(`customer_groups.credit.limit_exceeded:${ACCOUNT_ID}`)
  })

  test('decrypts an encrypted customer display_name before placing it in bodyVariables', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const tenantId = randomUUID()
    const encryptedScope = { tenantId, organizationId: ORG_ID }
    const policyEm = {
      execute: async (_sql: string, params: unknown[]) =>
        params[0] === CUSTOMER_ENTITY_ID
          ? [{ entity_id: CUSTOMER_ENTITY_ID, fields_json: [{ field: 'display_name' }] }]
          : [],
    }
    const kms: KmsService = {
      isHealthy: () => true,
      getTenantDek: async (id) => ({ tenantId: id, key: dekKey, fetchedAt: Date.now() }),
      createTenantDek: async (id) => ({ tenantId: id, key: dekKey, fetchedAt: Date.now() }),
    }
    const encryption = new TenantDataEncryptionService(policyEm as never, { kms, isolatedKeyCache: true })
    const encrypted = await encryption.encryptEntityPayload(
      CUSTOMER_ENTITY_ID,
      { display_name: 'Encrypted Holdings SA' },
      tenantId,
    )
    expect(encrypted.display_name).not.toBe('Encrypted Holdings SA')

    container.resolve.mockImplementation((name: string) => {
      if (name === 'notificationService') return { createBatch: mockCreateBatch, createForFeature: mockCreateForFeature }
      if (name === 'tenantEncryptionService') return encryption
      return undefined
    })

    const { em } = emWith({
      kind: [{ kind: 'company', display_name: encrypted.display_name as string }],
      manager: [{ user_id: MANAGER_ID }],
    })

    await createCreditLimitExceededNotification(container, em, encryptedScope, refusal)

    const [input] = mockCreateBatch.mock.calls[0]
    expect(input.bodyKey).toBe(CREDIT_LIMIT_EXCEEDED_BODY_WITH_CUSTOMER_KEY)
    expect(input.bodyVariables.customerName).toBe('Encrypted Holdings SA')
  })

  test('still delivers unnamed notification when customer name decryption hits EncryptionUnavailableError', async () => {
    container.resolve.mockImplementation((name: string) => {
      if (name === 'notificationService') return { createBatch: mockCreateBatch, createForFeature: mockCreateForFeature }
      if (name === 'tenantEncryptionService') {
        return {
          decryptEntityPayload: jest.fn(async () => {
            throw new EncryptionUnavailableError()
          }),
        }
      }
      return undefined
    })
    const { em } = emWith({
      kind: [{ kind: 'company', display_name: 'sealed-value' }],
      manager: [{ user_id: MANAGER_ID }],
    })

    await createCreditLimitExceededNotification(container, em, scope, refusal)

    expect(mockCreateBatch).toHaveBeenCalledTimes(1)
    const [input] = mockCreateBatch.mock.calls[0]
    expect(input.bodyKey).toBe('customer_groups.notifications.creditLimitExceeded.body')
    expect(input.bodyVariables).not.toHaveProperty('customerName')
    expect(input.linkHref).toBe(companyHref)
  })

  test('all five locales define creditLimitExceeded bodyWithCustomer and auditBodyWithCustomer with required placeholders', () => {
    const locales: Array<[string, Record<string, string>]> = [
      ['en', enLocale],
      ['pl', plLocale],
      ['de', deLocale],
      ['es', esLocale],
      ['ko', koLocale],
    ]
    for (const [, dict] of locales) {
      const bodyWithCustomer = dict[CREDIT_LIMIT_EXCEEDED_BODY_WITH_CUSTOMER_KEY]
      const auditBodyWithCustomer = dict[CREDIT_LIMIT_EXCEEDED_AUDIT_BODY_WITH_CUSTOMER_KEY]
      expect(bodyWithCustomer).toBeTruthy()
      expect(auditBodyWithCustomer).toBeTruthy()
      for (const placeholder of ['{customerName}', '{requestedAmount}', '{exposure}', '{creditLimit}', '{currencyCode}']) {
        expect(bodyWithCustomer).toContain(placeholder)
      }
      for (const placeholder of ['{customerName}', '{exposure}', '{creditLimit}', '{currencyCode}']) {
        expect(auditBodyWithCustomer).toContain(placeholder)
      }
    }
  })

  test('sends nothing for a refused reinstatement (sourceType order)', async () => {
    const { em, execute } = emWith({ kind: [{ kind: 'company' }], manager: [{ user_id: MANAGER_ID }] })

    await createCreditLimitExceededNotification(container, em, scope, { ...refusal, sourceType: 'order' })

    expect(container.resolve).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    expect(mockCreateBatch).not.toHaveBeenCalled()
    expect(mockCreateForFeature).not.toHaveBeenCalled()
  })

  test('does nothing when notifications are disabled or the service is not registered', async () => {
    const { em, execute } = emWith({ kind: [{ kind: 'company' }] })
    mockEnabledModules.delete('notifications')
    await createCreditLimitExceededNotification(container, em, scope, refusal)
    expect(container.resolve).not.toHaveBeenCalled()

    mockEnabledModules.add('notifications')
    container.resolve.mockReturnValue(undefined)
    await createCreditLimitExceededNotification(container, em, scope, refusal)

    expect(container.resolve).toHaveBeenCalledWith('notificationService', { allowUnregistered: true })
    expect(execute).not.toHaveBeenCalled()
    expect(mockCreateBatch).not.toHaveBeenCalled()
    expect(mockCreateForFeature).not.toHaveBeenCalled()
  })

  test('scopes both lookups by tenant and organization', async () => {
    const { em, execute } = emWith({ kind: [{ kind: 'company' }], manager: [] })

    await createCreditLimitExceededNotification(container, em, scope, refusal)

    const params = execute.mock.calls.map(([, values]) => values)
    expect(params).toEqual(expect.arrayContaining([
      [CUSTOMER_ID, TENANT_ID, ORG_ID],
      [TENANT_ID, ORG_ID, CUSTOMER_ID],
    ]))
    for (const [sql] of execute.mock.calls) {
      expect(sql).toContain('organization_id = ?')
      expect(sql).toContain('deleted_at is null')
    }
  })

  test('propagates a notification failure to the caller', async () => {
    const failure = new Error('[internal] notifications down')
    mockCreateForFeature.mockRejectedValueOnce(failure)
    const { em } = emWith({ kind: [{ kind: 'company' }] })

    await expect(createCreditLimitExceededNotification(container, em, scope, refusal)).rejects.toThrow(failure)
  })

  test('falls back to credit managers when the account manager is no longer a recipient in the organization', async () => {
    const { em } = emWith({ kind: [{ kind: 'company' }], manager: [{ user_id: MANAGER_ID }] })
    mockCreateBatch.mockRejectedValueOnce(new CrudHttpError(404, { error: 'Notification recipient not found' }))

    await createCreditLimitExceededNotification(container, em, scope, refusal)

    expect(mockCreateBatch).toHaveBeenCalledTimes(1)
    expect(mockCreateForFeature).toHaveBeenCalledTimes(1)
    expect(mockCreateForFeature.mock.calls[0][0]).toMatchObject({
      type: 'customer_groups.credit.limit_exceeded',
      requiredFeature: 'customer_groups.credit.manage',
      restrictRecipientsToOrganization: true,
      linkHref: companyHref,
    })
    expect(mockCreateForFeature.mock.calls[0][1]).toEqual(scope)
  })

  test('rethrows a manager delivery failure that is not a missing recipient', async () => {
    const { em } = emWith({ kind: [{ kind: 'company' }], manager: [{ user_id: MANAGER_ID }] })
    const failure = new CrudHttpError(500, { error: 'boom' })
    mockCreateBatch.mockRejectedValueOnce(failure)

    await expect(createCreditLimitExceededNotification(container, em, scope, refusal)).rejects.toBe(failure)
    expect(mockCreateForFeature).not.toHaveBeenCalled()
  })
})
