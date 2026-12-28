import enDict from '../../i18n/en.json'
import plDict from '../../i18n/pl.json'
import deDict from '../../i18n/de.json'
import esDict from '../../i18n/es.json'
import koDict from '../../i18n/ko.json'
import { localizePaymentMethodName } from '../paymentMethodLabels'

function createTranslator(messages: Record<string, string>) {
  return (key: string, fallback?: string) => messages[key] ?? fallback ?? key
}

describe('localizePaymentMethodName', () => {
  const locales = {
    en: {
      dict: enDict as Record<string, string>,
      expected: {
        card: { name: 'Credit Card', label: 'Credit Card' },
        'bank-transfer': { name: 'Bank Transfer', label: 'Bank Transfer' },
        cod: { name: 'Cash on Delivery', label: 'Cash on Delivery' },
      },
    },
    pl: {
      dict: plDict as Record<string, string>,
      expected: {
        card: { name: 'Credit Card', label: 'Karta kredytowa' },
        'bank-transfer': { name: 'Bank Transfer', label: 'Przelew bankowy' },
        cod: { name: 'Cash on Delivery', label: 'Płatność przy odbiorze' },
      },
    },
    de: {
      dict: deDict as Record<string, string>,
      expected: {
        card: { name: 'Credit Card', label: 'Kreditkarte' },
        'bank-transfer': { name: 'Bank Transfer', label: 'Banküberweisung' },
        cod: { name: 'Cash on Delivery', label: 'Nachnahme' },
      },
    },
    es: {
      dict: esDict as Record<string, string>,
      expected: {
        card: { name: 'Credit Card', label: 'Tarjeta de crédito' },
        'bank-transfer': { name: 'Bank Transfer', label: 'Transferencia bancaria' },
        cod: { name: 'Cash on Delivery', label: 'Contra reembolso' },
      },
    },
    ko: {
      dict: koDict as Record<string, string>,
      expected: {
        card: { name: 'Credit Card', label: '신용카드' },
        'bank-transfer': { name: 'Bank Transfer', label: '계좌 이체' },
        cod: { name: 'Cash on Delivery', label: '착불 결제' },
      },
    },
  } as const

  it.each(Object.entries(locales))('localizes seeded payment methods for %s', (_locale, { dict, expected }) => {
    const t = createTranslator(dict)
    for (const [code, { name, label }] of Object.entries(expected)) {
      expect(localizePaymentMethodName(t, name, code)).toBe(label)
      expect(localizePaymentMethodName(t, name)).toBe(label)
      expect(localizePaymentMethodName(t, null, code)).toBe(label)
    }
  })

  it('preserves custom user-created payment methods verbatim', () => {
    const t = createTranslator(plDict as Record<string, string>)
    expect(localizePaymentMethodName(t, 'BLIK', 'blik')).toBe('BLIK')
    expect(localizePaymentMethodName(t, 'Invoice 30 days', 'invoice-30')).toBe('Invoice 30 days')
    expect(localizePaymentMethodName(t, 'Credit Card', 'custom-card')).toBe('Credit Card')
  })

  it('preserves user-renamed seeded payment methods verbatim', () => {
    const t = createTranslator(plDict as Record<string, string>)
    expect(localizePaymentMethodName(t, 'Corporate Visa', 'card')).toBe('Corporate Visa')
    expect(localizePaymentMethodName(t, 'SEPA Wire EU', 'bank-transfer')).toBe('SEPA Wire EU')
    expect(localizePaymentMethodName(t, 'Courier Cash', 'cod')).toBe('Courier Cash')
  })

  it('handles empty and null inputs gracefully', () => {
    const t = createTranslator(plDict as Record<string, string>)
    expect(localizePaymentMethodName(t, null, null)).toBe('')
    expect(localizePaymentMethodName(t, undefined, undefined)).toBe('')
    expect(localizePaymentMethodName(t, '   ', '   ')).toBe('')
  })
})
