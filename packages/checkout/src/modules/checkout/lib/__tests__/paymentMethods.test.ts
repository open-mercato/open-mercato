const mockFindOneWithDecryption = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

import { listCheckoutPaymentMethods, listSessionPaymentMethods, paymentMethodCode, supportsCurrency } from '../paymentMethods'

const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }

type Descriptor = { providerKey: string; label: string; isConfigured: boolean; sessionConfig?: { supportedCurrencies?: '*' | string[] } }

function descriptor(providerKey: string, overrides: Partial<Descriptor> = {}): Descriptor {
  return { providerKey, label: `${providerKey} label`, isConfigured: true, ...overrides }
}

function containerWith(descriptors: Descriptor[] | null) {
  const listResolved = jest.fn(async () => descriptors ?? [])
  const em = { name: 'em' }
  return {
    listResolved,
    em,
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'paymentGatewayDescriptorService' && descriptors) return { listResolved }
        const error = new Error(`Could not resolve '${name}'.`)
        error.name = 'AwilixResolutionError'
        throw error
      },
    },
  }
}

beforeEach(() => {
  mockFindOneWithDecryption.mockReset()
})

describe('listCheckoutPaymentMethods (§5.5, D-CH2b-2)', () => {
  it('lists every configured gateway as a gateway method, read in the session scope', async () => {
    const { container, listResolved } = containerWith([descriptor('stripe'), descriptor('tpay')])

    await expect(listCheckoutPaymentMethods(container, scope, { currencyCode: 'EUR', linkGatewayProviderKey: null })).resolves.toEqual([
      { providerKey: 'stripe', label: 'stripe label', kind: 'gateway' },
      { providerKey: 'tpay', label: 'tpay label', kind: 'gateway' },
    ])
    expect(listResolved).toHaveBeenCalledWith(scope)
  })

  it('drops an unconfigured gateway and one without the session currency', async () => {
    const { container } = containerWith([
      descriptor('stripe', { sessionConfig: { supportedCurrencies: '*' } }),
      descriptor('tpay', { sessionConfig: { supportedCurrencies: ['PLN'] } }),
      descriptor('autopay', { isConfigured: false }),
    ])

    const methods = await listCheckoutPaymentMethods(container, scope, { currencyCode: 'EUR', linkGatewayProviderKey: null })

    expect(methods.map(paymentMethodCode)).toEqual(['stripe'])
  })

  it('narrows to the link provider and ignores the buyer until CH6a', async () => {
    const { container } = containerWith([descriptor('stripe'), descriptor('tpay')])

    const methods = await listCheckoutPaymentMethods(container, scope, {
      currencyCode: 'EUR',
      linkGatewayProviderKey: 'tpay',
      buyer: { customerId: 'customer-1', customerIds: ['customer-1'] },
    })

    expect(methods).toEqual([{ providerKey: 'tpay', label: 'tpay label', kind: 'gateway' }])
  })

  it('answers no methods without paymentGatewayDescriptorService', async () => {
    const { container } = containerWith(null)

    await expect(listCheckoutPaymentMethods(container, scope, { currencyCode: 'EUR', linkGatewayProviderKey: null })).resolves.toEqual([])
  })

  it('treats an absent currency list as all currencies', () => {
    expect(supportsCurrency({ sessionConfig: undefined } as never, 'JPY')).toBe(true)
    expect(supportsCurrency({ sessionConfig: { supportedCurrencies: ['EUR'] } } as never, 'JPY')).toBe(false)
  })
})

describe('listSessionPaymentMethods', () => {
  it('reads the link of a link session in its own scope and lists its provider only', async () => {
    const { container, em } = containerWith([descriptor('stripe'), descriptor('tpay')])
    mockFindOneWithDecryption.mockResolvedValue({ id: 'link-1', gatewayProviderKey: 'stripe' })

    const methods = await listSessionPaymentMethods(container, scope, { linkId: 'link-1', currencyCode: 'EUR' })

    expect(methods.map(paymentMethodCode)).toEqual(['stripe'])
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      em,
      expect.anything(),
      { id: 'link-1', ...scope, deletedAt: null },
      undefined,
      scope,
    )
  })

  it('lists none for a link session whose link is gone or has no provider', async () => {
    const { container } = containerWith([descriptor('stripe')])
    for (const link of [null, { id: 'link-1', gatewayProviderKey: null }]) {
      mockFindOneWithDecryption.mockResolvedValueOnce(link)
      await expect(listSessionPaymentMethods(container, scope, { linkId: 'link-1', currencyCode: 'EUR' })).resolves.toEqual([])
    }
  })

  it('reads no link for a storefront session', async () => {
    const { container } = containerWith([descriptor('stripe')])

    await expect(listSessionPaymentMethods(container, scope, { linkId: null, currencyCode: 'EUR' })).resolves.toHaveLength(1)
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
  })
})
