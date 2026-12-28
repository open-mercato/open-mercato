export type DefaultPaymentMethodLabelDefinition = {
  code: string
  name: string
  labelKey: string
}

export const DEFAULT_PAYMENT_METHOD_LABELS: readonly DefaultPaymentMethodLabelDefinition[] = [
  {
    code: 'card',
    name: 'Credit Card',
    labelKey: 'sales.paymentMethods.defaults.card',
  },
  {
    code: 'bank-transfer',
    name: 'Bank Transfer',
    labelKey: 'sales.paymentMethods.defaults.bankTransfer',
  },
  {
    code: 'cod',
    name: 'Cash on Delivery',
    labelKey: 'sales.paymentMethods.defaults.cod',
  },
] as const

function normalizePaymentMethodLookup(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase()
}

const DEFAULT_BY_CODE = new Map<string, DefaultPaymentMethodLabelDefinition>(
  DEFAULT_PAYMENT_METHOD_LABELS.map((entry) => [normalizePaymentMethodLookup(entry.code), entry]),
)

const DEFAULT_BY_NAME = new Map<string, DefaultPaymentMethodLabelDefinition>(
  DEFAULT_PAYMENT_METHOD_LABELS.map((entry) => [normalizePaymentMethodLookup(entry.name), entry]),
)

export function localizePaymentMethodName(
  t: (key: string, fallback?: string) => string,
  name: string | null | undefined,
  code?: string | null,
): string {
  const trimmedName = typeof name === 'string' ? name.trim() : ''
  const trimmedCode = typeof code === 'string' ? code.trim() : ''
  if (!trimmedName && !trimmedCode) return ''

  if (trimmedCode) {
    const matchByCode = DEFAULT_BY_CODE.get(normalizePaymentMethodLookup(trimmedCode))
    if (!matchByCode) {
      return trimmedName || trimmedCode
    }
    const normalizedName = normalizePaymentMethodLookup(trimmedName)
    if (
      !normalizedName ||
      normalizedName === normalizePaymentMethodLookup(matchByCode.name) ||
      normalizedName === normalizePaymentMethodLookup(matchByCode.code)
    ) {
      return t(matchByCode.labelKey, matchByCode.name)
    }
    return trimmedName
  }

  const matchByName = DEFAULT_BY_NAME.get(normalizePaymentMethodLookup(trimmedName))
  if (matchByName) {
    return t(matchByName.labelKey, matchByName.name)
  }
  return trimmedName
}
