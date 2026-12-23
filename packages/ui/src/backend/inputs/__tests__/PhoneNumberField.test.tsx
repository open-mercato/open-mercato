/** @jest-environment jsdom */

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
  useOptionalLocale: () => undefined,
}))

jest.mock('@open-mercato/shared/lib/phone', () => ({
  extractPhoneDigits: (value: string | null | undefined) => {
    if (typeof value !== 'string') return ''
    const matches = value.match(/\d+/g)
    return matches ? matches.join('') : ''
  },
  validatePhoneNumber: (value: string | null | undefined) => {
    if (typeof value !== 'string') return { valid: true, normalized: null, digits: '', reason: null }
    const normalized = value.trim()
    if (!normalized) return { valid: true, normalized: null, digits: '', reason: null }
    const digits = normalized.replace(/\D/g, '')
    const valid = normalized.startsWith('+') && digits.length >= 7 && digits.length <= 15 && /^[+\d\s\-().]+$/.test(normalized)
    return { valid, normalized, digits, reason: valid ? null : 'invalid' }
  },
}))

import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import {
  PHONE_COUNTRIES,
  PhoneNumberField,
  buildPhoneCountryOptions,
  phoneCountryLabelKey,
  resolvePhoneCountryLabel,
  type PhoneCountry,
} from '../PhoneNumberField'

function PhoneFieldHarness(props: Partial<React.ComponentProps<typeof PhoneNumberField>>) {
  const [value, setValue] = React.useState<string | undefined>(undefined)

  return (
    <div>
      <PhoneNumberField value={value} onValueChange={setValue} {...props} />
      <output data-testid="value">{value ?? ''}</output>
    </div>
  )
}

describe('PhoneNumberField', () => {
  it('keeps invalid input and shows the provided invalid label on blur', () => {
    render(<PhoneFieldHarness invalidLabel="Use an international phone number." />)

    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: '12345' } })
    fireEvent.blur(input)

    expect(input).toHaveValue('12345')
    expect(screen.getByText('Use an international phone number.')).toBeInTheDocument()
    expect(screen.getByTestId('value')).toHaveTextContent('12345')
  })

  it('trims and persists a valid phone number on blur', () => {
    render(<PhoneFieldHarness invalidLabel="Use an international phone number." />)

    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: '  +48 123 456 789  ' } })
    fireEvent.blur(input)

    // Blur also resyncs the country picker + local-number split from the
    // final `value`, so a typed dial code is no longer redundantly repeated
    // inside the local-number input once it matches a known country.
    expect(screen.getByLabelText('Country code')).toHaveTextContent('+48')
    expect(input).toHaveValue('123 456 789')
    expect(screen.getByTestId('value')).toHaveTextContent('+48 123 456 789')
    expect(screen.queryByText('Use an international phone number.')).not.toBeInTheDocument()
  })

  it('renders an external field error instead of the blur-time validation hint', () => {
    render(
      <PhoneFieldHarness
        invalidLabel="Use an international phone number."
        externalError="Server says the phone is invalid."
      />,
    )

    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: '12345' } })
    fireEvent.blur(input)

    expect(screen.getByText('Server says the phone is invalid.')).toBeInTheDocument()
    expect(screen.queryByText('Use an international phone number.')).not.toBeInTheDocument()
    expect(input).toHaveAttribute('aria-invalid', 'true')
  })

  it('honours a restricted country list via the countries prop', () => {
    render(
      <PhoneFieldHarness
        value="+383 44 123 456"
        countries={[{ iso2: 'PL', dialCode: '+48', label: 'Poland', flag: '🇵🇱' }]}
      />,
    )

    // The value still parses against the full dictionary (Kosovo), but the
    // picker only offers the restricted list.
    expect(screen.getByText('+383')).toBeInTheDocument()
  })

  it('resyncs the input to a value the parent normalised during typing, once the field blurs', () => {
    function NormalizingHarness() {
      const [value, setValue] = React.useState<string | undefined>(undefined)
      const handleValueChange = (next: string | undefined) => {
        // Simulates a parent that collapses a redundant `00<dialcode>`
        // international prefix into the canonical `+<dialcode>` form.
        setValue(next ? next.replace('+48 0048', '+48') : next)
      }
      return (
        <div>
          <PhoneNumberField value={value} onValueChange={handleValueChange} defaultCountryIso2="PL" />
          <output data-testid="value">{value ?? ''}</output>
        </div>
      )
    }

    render(<NormalizingHarness />)

    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: '0048601123456' } })
    expect(screen.getByTestId('value')).toHaveTextContent('+48601123456')

    fireEvent.blur(input)

    expect(screen.getByTestId('value')).toHaveTextContent('+48601123456')
    expect(input).toHaveValue('601123456')
  })
})

describe('PhoneNumberField external label', () => {
  it('names the number input by the element a host points it at', () => {
    render(
      <div>
        <span id="phone-label">Primary phone</span>
        <PhoneFieldHarness ariaLabelledBy="phone-label" placeholder="+00 000 000 000" />
      </div>,
    )

    expect(screen.getByRole('textbox', { name: 'Primary phone' })).toHaveAttribute('aria-labelledby', 'phone-label')
    expect(screen.getByRole('combobox', { name: 'Country code' })).toBeInTheDocument()
  })

  it('adds no label reference when the host supplies none', () => {
    render(<PhoneFieldHarness />)

    expect(screen.getByRole('textbox')).not.toHaveAttribute('aria-labelledby')
  })
})

describe('PhoneNumberField country dictionary', () => {
  it('exposes a complete, well-formed geographic dictionary', () => {
    expect(PHONE_COUNTRIES.length).toBeGreaterThan(200)

    for (const country of PHONE_COUNTRIES) {
      expect(country.iso2).toMatch(/^[A-Z]{2}$/)
      expect(country.dialCode).toMatch(/^\+\d+$/)
      expect(country.label.length).toBeGreaterThan(0)
      expect(country.flag.length).toBeGreaterThan(0)
    }

    const isoCodes = PHONE_COUNTRIES.map((country) => country.iso2)
    expect(new Set(isoCodes).size).toBe(isoCodes.length)
  })

  it('includes representative codes from every numbering zone', () => {
    const dialByIso = new Map(PHONE_COUNTRIES.map((country) => [country.iso2, country.dialCode]))
    expect(dialByIso.get('XK')).toBe('+383')
    expect(dialByIso.get('BS')).toBe('+1242')
    expect(dialByIso.get('BR')).toBe('+55')
    expect(dialByIso.get('AU')).toBe('+61')
    expect(dialByIso.get('JP')).toBe('+81')
    expect(dialByIso.get('TR')).toBe('+90')
    expect(dialByIso.get('PS')).toBe('+970')
  })

  it('excludes non-geographic international service codes', () => {
    for (const code of ['+800', '+808', '+870', '+881', '+882']) {
      expect(PHONE_COUNTRIES.some((country) => country.dialCode === code)).toBe(false)
    }
  })

  it('derives each flag emoji from the ISO code', () => {
    expect(PHONE_COUNTRIES.find((country) => country.iso2 === 'US')?.flag).toBe('🇺🇸')
    expect(PHONE_COUNTRIES.find((country) => country.iso2 === 'XK')?.flag).toBe('🇽🇰')
  })
})

describe('PhoneNumberField initial country detection', () => {
  const cases: Array<[string, string]> = [
    ['+1242 555 0100', '+1242'],
    ['+1 212 555 1234', '+1'],
    ['+383 44 123 456', '+383'],
    ['+55 11 91234 5678', '+55'],
    ['+61 2 1234 5678', '+61'],
    ['+81 3 1234 5678', '+81'],
    ['+90 212 123 4567', '+90'],
    ['+970 59 123 4567', '+970'],
    ['+44 20 7946 0000', '+44'],
  ]

  it.each(cases)('resolves %s to dial code %s (longest prefix, sovereign first)', (value, expected) => {
    render(<PhoneFieldHarness value={value} />)
    expect(screen.getByText(expected)).toBeInTheDocument()
  })
})

const englishOnly: TranslateFn = (key, fallback) => (typeof fallback === 'string' ? fallback : key)

describe('PhoneNumberField country name localization', () => {
  const poland = PHONE_COUNTRIES.find((country) => country.iso2 === 'PL') as PhoneCountry

  it('builds the translation key from the ISO 3166-1 alpha-2 code', () => {
    expect(phoneCountryLabelKey('pl')).toBe('ui.inputs.phoneNumberField.countryName.PL')
  })

  it('prefers a locale-file entry over every other source', () => {
    const withOverride: TranslateFn = (key, fallback) =>
      key === 'ui.inputs.phoneNumberField.countryName.PL' ? 'Rzeczpospolita Polska' : englishOnly(key, fallback)

    expect(resolvePhoneCountryLabel(poland, withOverride, 'pl')).toBe('Rzeczpospolita Polska')
  })

  it('localizes an untranslated country through the active locale region data', () => {
    expect(resolvePhoneCountryLabel(poland, englishOnly, 'pl')).toBe('Polska')
    expect(resolvePhoneCountryLabel(poland, englishOnly, 'de')).toBe('Polen')
  })

  it('falls back to the English label when no locale is in scope', () => {
    expect(resolvePhoneCountryLabel(poland, englishOnly, undefined)).toBe('Poland')
  })

  it('keeps the curated English dictionary names under an English locale', () => {
    const antigua = PHONE_COUNTRIES.find((country) => country.iso2 === 'AG') as PhoneCountry

    expect(resolvePhoneCountryLabel(poland, englishOnly, 'en')).toBe('Poland')
    // CLDR spells this "Antigua & Barbuda"; the dictionary wins so existing
    // English copy is never silently rewritten.
    expect(antigua.label).toBe('Antigua and Barbuda')
    expect(resolvePhoneCountryLabel(antigua, englishOnly, 'en')).toBe('Antigua and Barbuda')
    expect(resolvePhoneCountryLabel(antigua, englishOnly, 'en-GB')).toBe('Antigua and Barbuda')
  })

  it('falls back to the English label for a code the runtime cannot name', () => {
    const unassigned: PhoneCountry = { iso2: 'QQ', dialCode: '+999', label: 'Nowhere', flag: '' }
    const malformed: PhoneCountry = { iso2: 'QQQ', dialCode: '+999', label: 'Nowhere', flag: '' }

    expect(resolvePhoneCountryLabel(unassigned, englishOnly, 'pl')).toBe('Nowhere')
    expect(resolvePhoneCountryLabel(malformed, englishOnly, 'pl')).toBe('Nowhere')
  })
})

describe('PhoneNumberField country option list', () => {
  it('localizes the built-in list and re-sorts it for the active locale', () => {
    const options = buildPhoneCountryOptions(undefined, englishOnly, 'pl')

    expect(options).toHaveLength(PHONE_COUNTRIES.length)
    expect(options.find((option) => option.country.iso2 === 'DE')?.label).toBe('Niemcy')

    const labels = options.map((option) => option.label)
    const sorted = [...labels].sort((a, b) => a.localeCompare(b, 'pl', { sensitivity: 'base' }))
    expect(labels).toEqual(sorted)
  })

  it('keeps a caller-supplied list authoritative in both label and order', () => {
    const supplied: PhoneCountry[] = [
      { iso2: 'DE', dialCode: '+49', label: 'Deutschland', flag: '🇩🇪' },
      { iso2: 'PL', dialCode: '+48', label: 'Rzeczpospolita', flag: '🇵🇱' },
    ]

    expect(buildPhoneCountryOptions(supplied, englishOnly, 'pl')).toEqual([
      { country: supplied[0], label: 'Deutschland' },
      { country: supplied[1], label: 'Rzeczpospolita' },
    ])
  })
})

describe('PhoneNumberField option list under an unusable locale', () => {
  it('falls back to English names and English collation instead of throwing', () => {
    const options = buildPhoneCountryOptions(undefined, englishOnly, 'not a locale tag')

    expect(options.find((option) => option.country.iso2 === 'DE')?.label).toBe('Germany')

    const labels = options.map((option) => option.label)
    const sorted = [...labels].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }))
    expect(labels).toEqual(sorted)
  })
})

describe('PhoneNumberField source options', () => {
  it('uses the translated country picker name and optional country asset', () => {
    render(<PhoneFieldHarness size={40} countryLabel="Numer kierunkowy kraju" renderCountryIcon={country => <img src={`${country.iso2}.svg`} alt="" />} />)
    const picker = screen.getByRole('combobox', { name: 'Numer kierunkowy kraju' })
    expect(picker.querySelector('img')).toHaveAttribute('src', 'US.svg')
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '212 555 1234' } })
    fireEvent.blur(screen.getByRole('textbox'))
    expect(screen.getByTestId('value')).toHaveTextContent('+1 212 555 1234')
  })
})

describe('PhoneNumberField surface tokens', () => {
  it('uses bg-control on the enabled wrapper and keeps the inner country trigger transparent', () => {
    const { container } = render(<PhoneFieldHarness />)

    const wrapper = container.querySelector('[data-slot="phone-input-wrapper"]')
    expect(wrapper).toHaveClass('bg-control')
    expect(wrapper).not.toHaveClass('bg-background')

    const trigger = screen.getByRole('combobox', { name: 'Country code' })
    expect(trigger).toHaveClass('bg-transparent')
    expect(trigger).not.toHaveClass('bg-control')
  })

  it('uses bg-bg-disabled without bg-control on the disabled wrapper', () => {
    const { container } = render(<PhoneFieldHarness disabled />)

    const wrapper = container.querySelector('[data-slot="phone-input-wrapper"]')
    expect(wrapper).toHaveClass('bg-bg-disabled')
    expect(wrapper).not.toHaveClass('bg-control')
  })
})
