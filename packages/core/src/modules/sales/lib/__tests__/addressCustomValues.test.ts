import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { customerReferenceReader } from '@open-mercato/core/modules/customers/services/customerReferenceReader'
import { readCopiedAddressValues, resolvePrimaryAddressValues, serializePrimaryAddressValues } from '../addressCustomValues'

const mockLoadDefinitions = jest.fn(async () => new Map())
const mockSeal = jest.fn(async (_container: unknown, input: { values: Record<string, unknown> | null }) => input.values)

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async () => ({ customValues: { instructions: 'Later CRM edit' } })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))

jest.mock('@open-mercato/core/modules/entities/lib/addressCustomFields', () => ({
  ...jest.requireActual('@open-mercato/core/modules/entities/lib/addressCustomFields'),
  applyAddressCustomValues: jest.fn(async (_em: unknown, {
    previous, patch,
  }: { previous?: Record<string, unknown> | null; patch?: Record<string, unknown> }) => (
    patch ? { ...previous, ...patch } : previous ?? null
  )),
  loadAddressCustomFieldDefinitions: (...args: []) => mockLoadDefinitions(...args),
  sealAddressCustomValues: (...args: Parameters<typeof mockSeal>) => mockSeal(...args),
}))

const documentScope = {
  kind: 'quote' as const,
  tenantId: 'tenant-id',
  organizationId: 'organization-id',
}
const em = {} as EntityManager
const ctx = { container: {} } as CommandRuntimeContext
const postal = { addressLine1: '10 Address Lane' }
const previous = {
  billingAddressId: 'billing-source',
  shippingAddressId: 'shipping-source',
  billingAddressSnapshot: postal,
  shippingAddressSnapshot: postal,
  addressCustomValues: { billing: { instructions: 'Billing' }, shipping: { instructions: 'Shipping' } },
}

describe('Sales primary address custom values', () => {
  it('leaves a frozen bag unchanged when an ordinary update resends the same address ID', async () => {
    await expect(resolvePrimaryAddressValues(em, ctx, {
      ...documentScope, previous, current: previous, input: { shippingAddressId: 'shipping-source' },
    })).resolves.toBeUndefined()
  })

  it('clears only the slot whose source changes', async () => {
    await expect(resolvePrimaryAddressValues(em, ctx, {
      ...documentScope,
      previous,
      current: { ...previous, billingAddressId: 'replacement' },
      input: { billingAddressId: 'replacement' },
    })).resolves.toEqual({ shipping: { instructions: 'Shipping' } })
  })

  it('clears both slots when the document customer changes', async () => {
    await expect(resolvePrimaryAddressValues(em, ctx, {
      ...documentScope, customerChanged: true, previous, current: {}, input: {},
    })).resolves.toBeNull()
  })

  it('omits values with no active definition from the private response', () => {
    expect(serializePrimaryAddressValues({
      billing: { instructions: 'Billing', removed: 'Old value' },
      shipping: { removed: 'Other old value' },
    }, new Map([['instructions', {}]]))).toEqual({
      billingAddressCustomValues: { instructions: 'Billing' },
    })
  })

  it('reads serialized primary values and preserves the other slot during an edit', async () => {
    const stored = JSON.stringify(previous.addressCustomValues)
    expect(serializePrimaryAddressValues(stored, new Map([['instructions', {}]]))).toEqual({
      billingAddressCustomValues: previous.addressCustomValues.billing,
      shippingAddressCustomValues: previous.addressCustomValues.shipping,
    })
    await expect(resolvePrimaryAddressValues(em, ctx, {
      ...documentScope,
      previous: { ...previous, addressCustomValues: stored },
      current: previous,
      input: { billingAddressCustomValues: { instructions: 'Replacement' } },
    })).resolves.toEqual({ billing: { instructions: 'Replacement' }, shipping: previous.addressCustomValues.shipping })
  })

  it('rejects an unreadable value rather than replacing it with a blank bag', async () => {
    await expect(resolvePrimaryAddressValues(em, ctx, {
      ...documentScope,
      previous: { ...previous, addressCustomValues: 'unreadable stored value' },
      current: previous,
      input: { billingAddressCustomValues: { instructions: 'Replacement' } },
    })).rejects.toMatchObject({ status: 503 })
  })

  it('refuses to edit a stored document with an unrecognized address slot', async () => {
    await expect(resolvePrimaryAddressValues(em, ctx, {
      ...documentScope,
      previous: { ...previous, addressCustomValues: { unexpected: { note: 'Retain this value' } } },
      current: previous,
      input: { billingAddressCustomValues: { instructions: 'Replacement' } },
    })).rejects.toMatchObject({ status: 503 })
  })
})

describe('Sales address copy redo', () => {
  const canView = jest.fn(async () => true)
  const viewer = {
    auth: { sub: 'user-id' },
    container: {
      resolve: (key: string) => (key === 'customerReferenceReader' ? customerReferenceReader : { userHasAllFeatures: canView }),
    },
  } as unknown as CommandRuntimeContext
  const recorded = { id: 'quote-id', ...documentScope, ...previous }
  const frozen = { instructions: 'Originally copied' }
  const replay = {
    ...documentScope, previous, current: previous, customerId: 'customer-id', recordId: recorded.id,
    input: { shippingAddressId: previous.shippingAddressId, copyShippingAddressCustomValues: true },
    redoLogEntry: { commandPayload: { undo: {
      before: { quote: recorded },
      after: { quote: { ...recorded, addressCustomValues: { shipping: frozen } } },
    } } },
  }

  it('restores only the copied slot and rechecks access to the original source', async () => {
    const billing = { instructions: 'Later billing edit' }
    await expect(resolvePrimaryAddressValues(em, viewer, {
      ...replay, previous: { ...previous, addressCustomValues: { ...previous.addressCustomValues, billing } },
    })).resolves.toEqual({ billing, shipping: frozen })
    expect(canView).toHaveBeenCalledWith('user-id', ['customers.activities.view'], {
      tenantId: documentScope.tenantId, organizationId: documentScope.organizationId,
    })
    canView.mockResolvedValueOnce(false)
    await expect(resolvePrimaryAddressValues(em, viewer, replay)).rejects.toMatchObject({ status: 403 })
  })

  it('refuses to replay over a later edit to the copied slot', async () => {
    const shipping = { instructions: 'Different edit' }
    await expect(resolvePrimaryAddressValues(em, viewer, {
      ...replay, previous: { ...previous, addressCustomValues: { shipping } },
    })).rejects.toMatchObject({ status: 409 })
  })

  it('replays a direct patch only when the target slot still matches its undo snapshot', async () => {
    const input = { shippingAddressCustomValues: { instructions: 'Direct patch' } }
    const billing = { instructions: 'Later billing edit' }
    const shipping = { instructions: 'Later shipping edit' }
    await expect(resolvePrimaryAddressValues(em, viewer, {
      ...replay, input, previous: { ...previous, addressCustomValues: { ...previous.addressCustomValues, billing } },
    })).resolves.toEqual({ billing, shipping: input.shippingAddressCustomValues })
    await expect(resolvePrimaryAddressValues(em, viewer, {
      ...replay, input, previous: { ...previous, addressCustomValues: { shipping } },
    })).rejects.toMatchObject({ status: 409 })
  })

  it('rejects stale shipping address removal and leaves a postal-only replay independent of later custom edits', async () => {
    const edited = { ...previous, addressCustomValues: { shipping: { instructions: 'Later shipping edit' } } }
    await expect(resolvePrimaryAddressValues(em, viewer, {
      ...replay, previous: edited, current: { ...edited, shippingAddressSnapshot: null }, input: { shippingAddressSnapshot: null },
    })).rejects.toMatchObject({ status: 409 })
    await expect(resolvePrimaryAddressValues(em, viewer, {
      ...replay, previous: edited, current: edited, input: { shippingAddressSnapshot: postal },
    })).resolves.toBeUndefined()
  })

  it('restores a frozen additional-address copy only to the same parent and scope', async () => {
    const after = { ...documentScope, documentId: recorded.id, documentKind: 'quote', customerAddressId: 'source', addressCustomValues: frozen }
    const additional = { kind: 'quote' as const, parentId: recorded.id, logEntry: { commandPayload: { undo: { after } } } }
    await expect(readCopiedAddressValues(em, viewer, documentScope, 'customer-id', 'source', undefined, additional)).resolves.toEqual(frozen)
    expect(findOneWithDecryption).toHaveBeenLastCalledWith(em, expect.anything(), expect.objectContaining({ id: 'source', entity: 'customer-id' }),
      { fields: ['id', 'tenantId', 'organizationId'] }, documentScope)
    await expect(readCopiedAddressValues(em, viewer, documentScope, 'customer-id', 'source', undefined, { ...additional, parentId: 'other' }))
      .rejects.toMatchObject({ status: 409 })
    await expect(readCopiedAddressValues(em, viewer, { ...documentScope, organizationId: 'other' }, 'customer-id', 'source', undefined, additional))
      .rejects.toMatchObject({ status: 409 })
  })

  it('returns 404 when customerReferenceReader is unavailable (Customers disabled)', async () => {
    const withoutCustomers = {
      auth: { sub: 'user-id' },
      container: {
        resolve: (key: string) => (key === 'customerReferenceReader' ? undefined : { userHasAllFeatures: canView }),
      },
    } as unknown as CommandRuntimeContext
    await expect(readCopiedAddressValues(em, withoutCustomers, documentScope, 'customer-id', 'source'))
      .rejects.toMatchObject({ status: 404 })
  })
})
