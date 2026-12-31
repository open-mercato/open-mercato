/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { render } from '@testing-library/react'
import { ConfigureStep, type ConfigureStepProps } from '../components/ConfigureStep'
import enDict from '../../../i18n/en.json'
import plDict from '../../../i18n/pl.json'
import deDict from '../../../i18n/de.json'
import esDict from '../../../i18n/es.json'
import koDict from '../../../i18n/ko.json'

let activeDict: Record<string, string> = enDict

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string) => activeDict[key] ?? fallback ?? key,
}))

const baseProps: ConfigureStepProps = {
  origin: { countryCode: '', postalCode: '', city: '', line1: '' },
  destination: { countryCode: '', postalCode: '', city: '', line1: '' },
  packages: [{ weightKg: 1, lengthCm: 20, widthCm: 15, heightCm: 10 }],
  labelFormat: 'pdf',
  senderContact: { phone: '', email: '' },
  receiverContact: { phone: '', email: '' },
  targetPoint: '',
  c2cSendingMethod: '',
  isFetchingRates: false,
  canProceed: false,
  senderContactErrors: { email: null, phone: null },
  receiverContactErrors: { email: null, phone: null },
  dropOffPointQuery: '',
  dropOffPoints: [],
  isFetchingDropOffPoints: false,
  dropOffPointsError: null,
  onOriginChange: jest.fn(),
  onDestinationChange: jest.fn(),
  onPackagesChange: jest.fn(),
  onLabelFormatChange: jest.fn(),
  onSenderContactChange: jest.fn(),
  onReceiverContactChange: jest.fn(),
  onTargetPointChange: jest.fn(),
  onC2cSendingMethodChange: jest.fn(),
  onSearchDropOffPoints: jest.fn(),
  onBack: jest.fn(),
  onNext: jest.fn(),
}

describe('ConfigureStep localized contact placeholders', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    activeDict = enDict
  })

  const locales: Array<{
    code: string
    dict: Record<string, string>
    phone: string
    senderEmail: string
    receiverEmail: string
  }> = [
    {
      code: 'en',
      dict: enDict,
      phone: 'e.g. 500000000',
      senderEmail: 'e.g. sender@example.com',
      receiverEmail: 'e.g. receiver@example.com',
    },
    {
      code: 'pl',
      dict: plDict,
      phone: 'np. 500000000',
      senderEmail: 'np. nadawca@example.com',
      receiverEmail: 'np. odbiorca@example.com',
    },
    {
      code: 'de',
      dict: deDict,
      phone: 'z. B. 500000000',
      senderEmail: 'z. B. absender@example.com',
      receiverEmail: 'z. B. empfaenger@example.com',
    },
    {
      code: 'es',
      dict: esDict,
      phone: 'p. ej. 500000000',
      senderEmail: 'p. ej. remitente@example.com',
      receiverEmail: 'p. ej. destinatario@example.com',
    },
    {
      code: 'ko',
      dict: koDict,
      phone: '예: 500000000',
      senderEmail: '예: sender@example.com',
      receiverEmail: '예: receiver@example.com',
    },
  ]

  it.each(locales)(
    'renders localized sender and receiver contact placeholders for locale $code',
    ({ code, dict, phone, senderEmail, receiverEmail }) => {
      activeDict = dict
      const { container } = render(<ConfigureStep {...baseProps} />)

      const senderPhone = container.querySelector('#sender-phone') as HTMLInputElement | null
      const senderEmailInput = container.querySelector('#sender-email') as HTMLInputElement | null
      const receiverPhone = container.querySelector('#receiver-phone') as HTMLInputElement | null
      const receiverEmailInput = container.querySelector('#receiver-email') as HTMLInputElement | null

      expect(senderPhone?.placeholder).toBe(phone)
      expect(senderEmailInput?.placeholder).toBe(senderEmail)
      expect(receiverPhone?.placeholder).toBe(phone)
      expect(receiverEmailInput?.placeholder).toBe(receiverEmail)

      if (code !== 'en') {
        const placeholders = [
          senderPhone?.placeholder ?? '',
          senderEmailInput?.placeholder ?? '',
          receiverPhone?.placeholder ?? '',
          receiverEmailInput?.placeholder ?? '',
        ]
        for (const placeholder of placeholders) {
          expect(placeholder).not.toContain('e.g.')
        }
      }
    },
  )

  it('falls back to English placeholders when translation keys are missing', () => {
    activeDict = {}
    const { container } = render(<ConfigureStep {...baseProps} />)

    expect((container.querySelector('#sender-phone') as HTMLInputElement | null)?.placeholder).toBe('e.g. 500000000')
    expect((container.querySelector('#sender-email') as HTMLInputElement | null)?.placeholder).toBe('e.g. sender@example.com')
    expect((container.querySelector('#receiver-phone') as HTMLInputElement | null)?.placeholder).toBe('e.g. 500000000')
    expect((container.querySelector('#receiver-email') as HTMLInputElement | null)?.placeholder).toBe('e.g. receiver@example.com')
  })
})
