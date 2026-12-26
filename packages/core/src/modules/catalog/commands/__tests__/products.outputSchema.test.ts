jest.mock('../../lib/customer-price-lock', () => ({
  lockCatalogPriceCustomers: jest.fn().mockResolvedValue(undefined),
  lockCatalogPriceWrite: jest.fn().mockResolvedValue(undefined),
  writeCatalogPrices: async (_em: unknown, mutate: () => Promise<unknown>) => mutate(),
}))

/** @jest-environment node */

/**
 * Product commands are named high-value by
 * `.ai/specs/2026-07-26-workflows-ux-redesign.md`. `catalog.products.update` is
 * now declared workflow-safe (`catalog/workflows.ts`) and is therefore tickable
 * per tenant, so its contract finally reaches an author; create and delete stay
 * undeclared on purpose. These tests pin the declared shapes and assert that the
 * flattener turns them into a pickable ledger entry — the check that fails
 * loudly if a future schema flattens to nothing useful.
 */

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { flattenSchemaToContract } from '@open-mercato/core/modules/workflows/lib/ledger-schema-flatten'
import '../products'

const productCommandIds = [
  'catalog.products.create',
  'catalog.products.update',
  'catalog.products.delete',
]

describe('product command outputSchema', () => {
  const productId = '9c1e4b8a-6d2f-4a1b-8c3d-5e7f0a2b4c6d'
  const updatedAt = '2026-09-30T10:00:00.000Z'
  const validOutputs: Record<string, Record<string, string>> = {
    'catalog.products.create': { productId },
    'catalog.products.update': { productId, updatedAt },
    'catalog.products.delete': { productId },
  }

  it.each(productCommandIds)('declares an outputSchema on %s that parses a valid output', (commandId) => {
    const outputSchema = commandRegistry.outputSchemaOf(commandId)

    expect(outputSchema).not.toBeNull()
    expect(outputSchema!.safeParse(validOutputs[commandId]).success).toBe(true)
  })

  it('requires the persisted updatedAt on catalog.products.update', () => {
    const outputSchema = commandRegistry.outputSchemaOf('catalog.products.update')

    expect(outputSchema).not.toBeNull()
    expect(outputSchema!.safeParse({ productId }).success).toBe(false)
  })

  it.each(productCommandIds)('rejects payloads without a valid { productId: uuid } on %s', (commandId) => {
    const outputSchema = commandRegistry.outputSchemaOf(commandId)

    expect(outputSchema).not.toBeNull()
    expect(outputSchema!.safeParse({ productId: 'not-a-uuid' }).success).toBe(false)
    expect(outputSchema!.safeParse({}).success).toBe(false)
    expect(outputSchema!.safeParse('junk').success).toBe(false)
    expect(outputSchema!.safeParse(null).success).toBe(false)
  })

  it('flattens into a pickable ledger entry rather than degrading to unknown', () => {
    const outputSchema = commandRegistry.outputSchemaOf('catalog.products.update')

    expect(outputSchema).not.toBeNull()
    expect(flattenSchemaToContract(outputSchema!)).toEqual({
      entries: [
        { path: 'productId', type: 'text' },
        { path: 'updatedAt', type: 'text' },
        { path: 'offers', type: 'object' },
        { path: 'offerChangesProtocol', type: 'unknown' },
      ],
    })
  })
})
