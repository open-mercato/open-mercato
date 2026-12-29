import type { EntityManager } from '@mikro-orm/postgresql'
import type {
  PaymentGatewayDescriptorService,
  ResolvedPaymentGatewayDescriptor,
} from '@open-mercato/core/modules/payment_gateways/lib/descriptor-service'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CheckoutLink } from '../data/entities'

/** §5.5 methods. Release 5 lists gateways only; `on_account` and `request_quote` come with CH6a. */
export type CheckoutPaymentMethod =
  | { providerKey: string; label: string; kind: 'gateway' }
  | { kind: 'on_account' }
  | { kind: 'request_quote' }

/** The buyer identity CH6a reads for `on_account`/`request_quote`; accepted and ignored until then. */
export type CheckoutPaymentMethodsBuyer = { customerId: string | null; customerIds: string[] }

export type CheckoutPaymentMethodsScope = { tenantId: string; organizationId: string }

export function supportsCurrency(descriptor: Pick<ResolvedPaymentGatewayDescriptor, 'sessionConfig'>, currencyCode: string): boolean {
  const supported = descriptor.sessionConfig?.supportedCurrencies
  if (!supported || supported === '*') return true
  return supported.includes(currencyCode)
}

/** The code `POST …/payment` stores for a method: the provider key of a gateway, the kind otherwise. */
export function paymentMethodCode(method: CheckoutPaymentMethod): string {
  return method.kind === 'gateway' ? method.providerKey : method.kind
}

/**
 * §5.5 (D-CH2b-2): every configured gateway of the organization that supports the session
 * currency. Stores have no gateway selection yet, so a storefront session sees all of them; a
 * pay-link session sees only its link's provider. The §12.1 activation gate is applied by CH5a.
 */
export async function listCheckoutPaymentMethods(
  container: SoftResolver,
  scope: CheckoutPaymentMethodsScope,
  input: {
    currencyCode: string
    linkGatewayProviderKey: string | null
    buyer?: CheckoutPaymentMethodsBuyer | null
  },
): Promise<CheckoutPaymentMethod[]> {
  const descriptorService = tryResolve<PaymentGatewayDescriptorService>(container, 'paymentGatewayDescriptorService')
  if (!descriptorService) return []
  const resolved = await descriptorService.listResolved(scope)
  return resolved
    .filter((descriptor) => descriptor.isConfigured && supportsCurrency(descriptor, input.currencyCode))
    .filter((descriptor) => !input.linkGatewayProviderKey || descriptor.providerKey === input.linkGatewayProviderKey)
    .map((descriptor) => ({ providerKey: descriptor.providerKey, label: descriptor.label, kind: 'gateway' as const }))
}

/** The methods of the current session; a link session whose link has no provider lists none. */
export async function listSessionPaymentMethods(
  container: SoftResolver,
  scope: CheckoutPaymentMethodsScope,
  session: { linkId?: string | null; currencyCode: string },
): Promise<CheckoutPaymentMethod[]> {
  let linkGatewayProviderKey: string | null = null
  if (session.linkId) {
    const em = container.resolve('em') as EntityManager
    const link = await findOneWithDecryption(
      em,
      CheckoutLink,
      { id: session.linkId, ...scope, deletedAt: null },
      undefined,
      scope,
    )
    linkGatewayProviderKey = link?.gatewayProviderKey ?? null
    if (!linkGatewayProviderKey) return []
  }
  return listCheckoutPaymentMethods(container, scope, { currencyCode: session.currencyCode, linkGatewayProviderKey })
}
