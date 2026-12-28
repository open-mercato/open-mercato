/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import * as encryptionFind from '@open-mercato/shared/lib/encryption/find'
import { SalesOrderLine, SalesQuoteLine } from '../../data/entities'
import { computeDocumentLineSubtotals } from '../lineSubtotals'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const DOC_ID = '33333333-3333-4333-8333-333333333333'

function createContainer(decimalPlaces: number | null, opts?: { active?: boolean }) {
  const active = opts?.active ?? true
  return {
    resolve: (token: string) => {
      if (token !== 'currencyPrecisionService') return null
      return {
        getCurrency: async ({ code }: { code: string }) =>
          active && decimalPlaces !== null ? { code, decimalPlaces, symbol: null } : null,
        getDecimalPlaces: async () => decimalPlaces,
      }
    },
  }
}

describe('computeDocumentLineSubtotals (#5494)', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('sums active order lines via findWithDecryption using Money without losing precision on clamped-discount orders', async () => {
    const findWithDecryptionSpy = jest.spyOn(encryptionFind, 'findWithDecryption')
    const find = jest.fn(async () => [
      { id: 'line-1', totalNetAmount: '60.0000', totalGrossAmount: '73.8000' },
      { id: 'line-2', totalNetAmount: '40.0000', totalGrossAmount: '49.2000' },
    ])
    const em = { find } as unknown as EntityManager
    const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }

    const result = await computeDocumentLineSubtotals({
      container: createContainer(2),
      em,
      kind: 'order',
      documentId: DOC_ID,
      currencyCode: 'usd',
      scope,
    })

    expect(findWithDecryptionSpy).toHaveBeenCalledWith(
      em,
      SalesOrderLine,
      { order: DOC_ID, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
      { fields: ['id', 'totalNetAmount', 'totalGrossAmount'] },
      scope,
    )
    expect(find).toHaveBeenCalledWith(
      SalesOrderLine,
      { order: DOC_ID, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
      { fields: ['id', 'totalNetAmount', 'totalGrossAmount'] },
    )
    expect(result).toEqual({
      lineSubtotalNet: { amount: '100', currencyCode: 'USD' },
      lineSubtotalGross: { amount: '123', currencyCode: 'USD' },
    })
  })

  it('preserves high-precision currencies with more than 4 decimal places without rounding', async () => {
    const findWithDecryptionSpy = jest.spyOn(encryptionFind, 'findWithDecryption')
    const find = jest.fn(async () => [
      { id: 'line-1', totalNetAmount: '0.00012345', totalGrossAmount: '0.00012345' },
      { id: 'line-2', totalNetAmount: '0.00024690', totalGrossAmount: '0.00024690' },
    ])
    const em = { find } as unknown as EntityManager
    const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }

    const result = await computeDocumentLineSubtotals({
      container: createContainer(8),
      em,
      kind: 'quote',
      documentId: DOC_ID,
      currencyCode: 'XQA',
      scope,
    })

    expect(findWithDecryptionSpy).toHaveBeenCalledWith(
      em,
      SalesQuoteLine,
      { quote: DOC_ID, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
      { fields: ['id', 'totalNetAmount', 'totalGrossAmount'] },
      scope,
    )
    expect(find).toHaveBeenCalledWith(
      SalesQuoteLine,
      { quote: DOC_ID, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
      { fields: ['id', 'totalNetAmount', 'totalGrossAmount'] },
    )
    expect(result).toEqual({
      lineSubtotalNet: { amount: '0.00037035', currencyCode: 'XQA' },
      lineSubtotalGross: { amount: '0.00037035', currencyCode: 'XQA' },
    })
  })

  it('preserves 18-decimal precision even when the currency was deactivated after document creation', async () => {
    const find = jest.fn(async () => [
      { id: 'line-1', totalNetAmount: '1.123456789012345681', totalGrossAmount: '1.123456789012345681' },
    ])
    const em = { find } as unknown as EntityManager

    const result = await computeDocumentLineSubtotals({
      container: createContainer(18, { active: false }),
      em,
      kind: 'order',
      documentId: DOC_ID,
      currencyCode: 'XQB',
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
    })

    expect(result).toEqual({
      lineSubtotalNet: { amount: '1.123456789012345681', currencyCode: 'XQB' },
      lineSubtotalGross: { amount: '1.123456789012345681', currencyCode: 'XQB' },
    })
  })

  it('falls back to line scale when currencies service is unavailable', async () => {
    const find = jest.fn(async () => [
      { id: 'line-1', totalNetAmount: '0.00000125', totalGrossAmount: '0.00000150' },
    ])
    const em = { find } as unknown as EntityManager

    const result = await computeDocumentLineSubtotals({
      container: { resolve: () => null },
      em,
      kind: 'order',
      documentId: DOC_ID,
      currencyCode: 'XQC',
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
    })

    expect(result).toEqual({
      lineSubtotalNet: { amount: '0.00000125', currencyCode: 'XQC' },
      lineSubtotalGross: { amount: '0.0000015', currencyCode: 'XQC' },
    })
  })

  it('returns zero MoneyInput for documents with no active lines and null for invalid currency codes', async () => {
    const em = { find: jest.fn(async () => []) } as unknown as EntityManager

    await expect(
      computeDocumentLineSubtotals({
        container: createContainer(2),
        em,
        kind: 'order',
        documentId: DOC_ID,
        currencyCode: 'USD',
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      }),
    ).resolves.toEqual({
      lineSubtotalNet: { amount: '0', currencyCode: 'USD' },
      lineSubtotalGross: { amount: '0', currencyCode: 'USD' },
    })

    await expect(
      computeDocumentLineSubtotals({
        container: createContainer(2),
        em,
        kind: 'order',
        documentId: DOC_ID,
        currencyCode: 'INVALID',
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      }),
    ).resolves.toBeNull()
  })
})
