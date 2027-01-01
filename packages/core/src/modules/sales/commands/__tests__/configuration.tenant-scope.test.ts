/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { SalesPaymentMethod, SalesTaxRate } from '../../data/entities'

let activeLocale: 'en' | 'pl' = 'en'

const TRANSLATIONS: Record<'en' | 'pl', Record<string, string>> = {
  en: {
    'sales.errors.taxRateNotFound': 'Tax rate not found',
    'sales.errors.paymentMethodNotFound': 'Payment method not found',
  },
  pl: {
    'sales.errors.taxRateNotFound': 'Nie znaleziono stawki podatku',
    'sales.errors.paymentMethodNotFound': 'Nie znaleziono metody płatności',
  },
}

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: activeLocale,
    dict: TRANSLATIONS[activeLocale],
    t: (key: string) => TRANSLATIONS[activeLocale][key] ?? key,
    translate: (key: string, fallback?: string) => TRANSLATIONS[activeLocale][key] ?? fallback ?? key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn((em: { findOne: (entity: unknown, where: unknown) => unknown }, entity: unknown, where: unknown) =>
    em.findOne(entity, where),
  ),
  findWithDecryption: jest.fn().mockResolvedValue([]),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  splitCustomFieldPayload: jest.requireActual('@open-mercato/shared/lib/crud/custom-fields').splitCustomFieldPayload,
  loadCustomFieldValues: jest.fn().mockResolvedValue({}),
}))

jest.mock('@open-mercato/core/modules/entities/lib/helpers', () => ({
  setRecordCustomFields: jest.fn().mockResolvedValue(undefined),
}))

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const ORG_A = '33333333-3333-4333-8333-333333333333'
const ORG_A_OTHER = '44444444-4444-4444-8444-444444444444'
const ORG_B = '55555555-5555-4555-8555-555555555555'
const TAX_RATE_FOREIGN_ID = '66666666-6666-4666-8666-666666666666'
const TAX_RATE_OWN_ID = '77777777-7777-4777-8777-777777777777'
const TAX_RATE_SAME_TENANT_OTHER_ORG_ID = '88888888-8888-4888-8888-888888888888'
const TAX_RATE_UNKNOWN_ID = '99999999-9999-4999-8999-999999999999'
const PAYMENT_METHOD_FOREIGN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PAYMENT_METHOD_UNKNOWN_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

function buildTaxRate(id: string, tenantId: string, organizationId: string) {
  return {
    id,
    tenantId,
    organizationId,
    name: 'VAT 23',
    code: 'vat-23',
    rate: '23.0000',
    countryCode: 'PL',
    regionCode: null,
    postalCode: null,
    city: null,
    customerGroupId: null,
    productCategoryId: null,
    channelId: null,
    priority: 0,
    isCompound: false,
    isDefault: false,
    metadata: null,
    startsAt: null,
    endsAt: null,
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  }
}

function buildPaymentMethod(id: string, tenantId: string, organizationId: string) {
  return {
    id,
    tenantId,
    organizationId,
    name: 'Wire Transfer',
    code: 'wire',
    description: null,
    providerKey: null,
    terms: null,
    metadata: null,
    isActive: true,
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  }
}

function buildEm() {
  const taxRates = new Map<string, ReturnType<typeof buildTaxRate>>([
    [TAX_RATE_FOREIGN_ID, buildTaxRate(TAX_RATE_FOREIGN_ID, TENANT_B, ORG_B)],
    [TAX_RATE_OWN_ID, buildTaxRate(TAX_RATE_OWN_ID, TENANT_A, ORG_A)],
    [TAX_RATE_SAME_TENANT_OTHER_ORG_ID, buildTaxRate(TAX_RATE_SAME_TENANT_OTHER_ORG_ID, TENANT_A, ORG_A_OTHER)],
  ])
  const paymentMethods = new Map<string, ReturnType<typeof buildPaymentMethod>>([
    [PAYMENT_METHOD_FOREIGN_ID, buildPaymentMethod(PAYMENT_METHOD_FOREIGN_ID, TENANT_B, ORG_B)],
  ])

  const em = {
    findOne: jest.fn(async (entity: unknown, where: { id?: string; tenantId?: string; organizationId?: string }) => {
      if (entity === SalesTaxRate) {
        const record = where?.id ? taxRates.get(where.id) ?? null : null
        if (!record) return null
        if (where.tenantId && record.tenantId !== where.tenantId) return null
        if (where.organizationId && record.organizationId !== where.organizationId) return null
        return record
      }
      if (entity === SalesPaymentMethod) {
        const record = where?.id ? paymentMethods.get(where.id) ?? null : null
        if (!record) return null
        if (where.tenantId && record.tenantId !== where.tenantId) return null
        if (where.organizationId && record.organizationId !== where.organizationId) return null
        return record
      }
      return null
    }),
    execute: jest.fn(async () => undefined),
    flush: jest.fn(async () => undefined),
    remove: jest.fn(),
    nativeUpdate: jest.fn(async () => 0),
  }
  return { em, taxRates, paymentMethods }
}

function buildCtx(
  em: ReturnType<typeof buildEm>['em'],
  overrides: {
    tenantId?: string | null
    orgId?: string | null
    selectedOrganizationId?: string | null
    allowedIds?: string[] | null
    isSuperAdmin?: boolean
  } = {},
) {
  const tenantId = overrides.tenantId === undefined ? TENANT_A : overrides.tenantId
  const orgId = overrides.orgId === undefined ? ORG_A : overrides.orgId
  const selectedOrganizationId = overrides.selectedOrganizationId === undefined ? orgId : overrides.selectedOrganizationId
  const allowedIds = overrides.allowedIds === undefined ? (orgId ? [orgId] : null) : overrides.allowedIds
  return {
    container: {
      resolve: jest.fn((name: string) => {
        if (name === 'em') return { fork: () => em }
        if (name === 'dataEngine') return { markOrmEntityChange: jest.fn(), setCustomFields: jest.fn().mockResolvedValue(undefined) }
        return null
      }),
    },
    auth: { sub: 'admin-a', tenantId, orgId, isSuperAdmin: overrides.isSuperAdmin ?? false },
    selectedOrganizationId,
    organizationIds: allowedIds,
    organizationScope: {
      selectedId: selectedOrganizationId,
      filterIds: allowedIds,
      allowedIds,
      tenantId,
    },
  }
}

async function captureHttpError(run: () => Promise<unknown>): Promise<{ status: number; body: unknown }> {
  try {
    await run()
    throw new Error('Expected CrudHttpError to be thrown')
  } catch (err) {
    expect(err).toBeInstanceOf(CrudHttpError)
    const httpErr = err as CrudHttpError
    return { status: httpErr.status, body: httpErr.body }
  }
}

describe('sales configuration commands cross-tenant 404 parity (#14964)', () => {
  beforeAll(async () => {
    await import('../configuration')
  })

  beforeEach(() => {
    activeLocale = 'en'
    jest.clearAllMocks()
  })

  it.each(['en', 'pl'] as const)(
    'returns identical 404 status and body for foreign-tenant and unknown tax rate on update (%s)',
    async (locale) => {
      activeLocale = locale
      const { em } = buildEm()
      const ctx = buildCtx(em)
      const handler = commandRegistry.get('sales.tax-rates.update')
      expect(handler).toBeDefined()

      // Simulates PUT /api/sales/tax-rates where parseScopedCommandInput fills caller's own tenantId & organizationId
      const foreignErr = await captureHttpError(() =>
        handler!.execute(
          { id: TAX_RATE_FOREIGN_ID, name: 'Tampered', tenantId: TENANT_A, organizationId: ORG_A },
          ctx as never,
        ),
      )
      const unknownErr = await captureHttpError(() =>
        handler!.execute(
          { id: TAX_RATE_UNKNOWN_ID, name: 'Tampered', tenantId: TENANT_A, organizationId: ORG_A },
          ctx as never,
        ),
      )

      expect(foreignErr.status).toBe(404)
      expect(unknownErr.status).toBe(404)
      expect(foreignErr.body).toEqual(unknownErr.body)
      expect(foreignErr.body).toEqual({ error: TRANSLATIONS[locale]['sales.errors.taxRateNotFound'] })
      expect(em.flush).not.toHaveBeenCalled()
    },
  )

  it('allows updating own-tenant tax rate (control)', async () => {
    const { em, taxRates } = buildEm()
    const ctx = buildCtx(em)
    const handler = commandRegistry.get('sales.tax-rates.update')

    const result = await handler!.execute(
      { id: TAX_RATE_OWN_ID, name: 'Updated VAT', tenantId: TENANT_A, organizationId: ORG_A },
      ctx as never,
    )

    expect(result).toEqual({ taxRateId: TAX_RATE_OWN_ID })
    expect(taxRates.get(TAX_RATE_OWN_ID)?.name).toBe('Updated VAT')
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('preserves 403 cross-scope rejection for same-tenant different-organization tax rate (control)', async () => {
    const { em } = buildEm()
    const ctx = buildCtx(em)
    const handler = commandRegistry.get('sales.tax-rates.update')

    const sameTenantOtherOrgErr = await captureHttpError(() =>
      handler!.execute(
        { id: TAX_RATE_SAME_TENANT_OTHER_ORG_ID, name: 'Cross Org', tenantId: TENANT_A, organizationId: ORG_A },
        ctx as never,
      ),
    )

    expect(sameTenantOtherOrgErr.status).toBe(403)
    expect(sameTenantOtherOrgErr.body).toEqual({ error: 'Cross-tenant relation forbidden' })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('returns identical 404 status and body for foreign-tenant and unknown tax rate on delete (control)', async () => {
    const { em } = buildEm()
    const ctx = buildCtx(em)
    const handler = commandRegistry.get('sales.tax-rates.delete')

    const foreignErr = await captureHttpError(() =>
      handler!.execute({ id: TAX_RATE_FOREIGN_ID }, ctx as never),
    )
    const unknownErr = await captureHttpError(() =>
      handler!.execute({ id: TAX_RATE_UNKNOWN_ID }, ctx as never),
    )

    expect(foreignErr.status).toBe(404)
    expect(unknownErr.status).toBe(404)
    expect(foreignErr.body).toEqual(unknownErr.body)
    expect(em.remove).not.toHaveBeenCalled()
  })

  it('returns identical 404 status and body for foreign-tenant and unknown payment method via resolveScopeFromUpdate', async () => {
    const { em } = buildEm()
    const ctx = buildCtx(em)
    const handler = commandRegistry.get('sales.payment-methods.update')
    expect(handler).toBeDefined()

    const foreignErr = await captureHttpError(() =>
      handler!.execute(
        { id: PAYMENT_METHOD_FOREIGN_ID, name: 'Tampered', tenantId: TENANT_A, organizationId: ORG_A },
        ctx as never,
      ),
    )
    const unknownErr = await captureHttpError(() =>
      handler!.execute(
        { id: PAYMENT_METHOD_UNKNOWN_ID, name: 'Tampered', tenantId: TENANT_A, organizationId: ORG_A },
        ctx as never,
      ),
    )

    expect(foreignErr.status).toBe(404)
    expect(unknownErr.status).toBe(404)
    expect(foreignErr.body).toEqual(unknownErr.body)
    expect(foreignErr.body).toEqual({ error: 'Payment method not found' })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('allows a multi-org non-superadmin whose selected organization differs from home organization to update that organization tax rate', async () => {
    const { em, taxRates } = buildEm()
    const ctx = buildCtx(em, {
      orgId: ORG_A,
      selectedOrganizationId: ORG_A_OTHER,
      allowedIds: [ORG_A, ORG_A_OTHER],
    })
    const handler = commandRegistry.get('sales.tax-rates.update')

    const result = await handler!.execute(
      { id: TAX_RATE_SAME_TENANT_OTHER_ORG_ID, name: 'Selected Org VAT', tenantId: TENANT_A, organizationId: ORG_A_OTHER },
      ctx as never,
    )

    expect(result).toEqual({ taxRateId: TAX_RATE_SAME_TENANT_OTHER_ORG_ID })
    expect(taxRates.get(TAX_RATE_SAME_TENANT_OTHER_ORG_ID)?.name).toBe('Selected Org VAT')
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('allows a global superadmin (tenantId: null) to update a Tenant B tax rate, and 404s when superadmin has Tenant A selected', async () => {
    const { em, taxRates } = buildEm()
    const handler = commandRegistry.get('sales.tax-rates.update')

    const globalSuperadminCtx = buildCtx(em, {
      tenantId: null,
      orgId: null,
      selectedOrganizationId: ORG_B,
      allowedIds: null,
      isSuperAdmin: true,
    })
    const result = await handler!.execute(
      { id: TAX_RATE_FOREIGN_ID, name: 'Superadmin Updated', tenantId: TENANT_B, organizationId: ORG_B },
      globalSuperadminCtx as never,
    )
    expect(result).toEqual({ taxRateId: TAX_RATE_FOREIGN_ID })
    expect(taxRates.get(TAX_RATE_FOREIGN_ID)?.name).toBe('Superadmin Updated')

    const scopedSuperadminCtx = buildCtx(em, {
      tenantId: TENANT_A,
      orgId: ORG_A,
      selectedOrganizationId: ORG_A,
      allowedIds: null,
      isSuperAdmin: true,
    })
    const scopedErr = await captureHttpError(() =>
      handler!.execute(
        { id: TAX_RATE_FOREIGN_ID, name: 'Wrong Tenant', tenantId: TENANT_A, organizationId: ORG_A },
        scopedSuperadminCtx as never,
      ),
    )
    expect(scopedErr.status).toBe(404)
    expect(scopedErr.body).toEqual({ error: 'Tax rate not found' })
  })

  it('returns 404 for a non-superadmin without tenant context and in updateTaxRateCommand.prepare()', async () => {
    const { em } = buildEm()
    const handler = commandRegistry.get('sales.tax-rates.update')

    const noTenantCtx = buildCtx(em, { tenantId: null, isSuperAdmin: false })
    const noTenantErr = await captureHttpError(() =>
      handler!.execute(
        { id: TAX_RATE_FOREIGN_ID, name: 'No Tenant' },
        noTenantCtx as never,
      ),
    )
    expect(noTenantErr.status).toBe(404)
    expect(noTenantErr.body).toEqual({ error: 'Tax rate not found' })

    const tenantACtx = buildCtx(em)
    const prepareErr = await captureHttpError(() =>
      handler!.prepare!({ id: TAX_RATE_FOREIGN_ID }, tenantACtx as never),
    )
    expect(prepareErr.status).toBe(404)
    expect(prepareErr.body).toEqual({ error: 'Tax rate not found' })
  })
})
