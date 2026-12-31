/** @jest-environment jsdom */

import * as React from 'react'
import { render, screen } from '@testing-library/react'
import { AddressTiles } from '@open-mercato/ui/backend/detail'
import enCustomers from '../../../i18n/en.json'
import plCustomers from '../../../i18n/pl.json'
import deCustomers from '../../../i18n/de.json'
import esCustomers from '../../../i18n/es.json'
import koCustomers from '../../../i18n/ko.json'

function createDictionaryTranslator(dict: Record<string, string>) {
  return (key: string, fallback?: string, params?: Record<string, string | number>) => {
    const template = dict[key] ?? fallback ?? key
    if (!params) return template
    return template.replace(/\{\{(\w+)\}\}|\{(\w+)\}/g, (match, doubleKey: string, singleKey: string) => {
      const token = doubleKey || singleKey
      return String(params[token] ?? match)
    })
  }
}

describe('Customers address card localization (#11808)', () => {
  it('renders localized Polish fallback heading and primary badge for an unnamed primary address', () => {
    const t = createDictionaryTranslator(plCustomers)
    render(
      <AddressTiles
        addresses={[
          {
            id: 'addr-1',
            name: undefined,
            addressLine1: 'ul. Marszałkowska 1',
            city: 'Warszawa',
            postalCode: '00-001',
            country: 'PL',
            isPrimary: true,
          },
        ]}
        onCreate={jest.fn()}
        t={t}
        emptyLabel="Brak adresów"
      />,
    )

    const tile = screen.getByTestId('address-tile')
    expect(tile).toHaveTextContent('Adres')
    expect(tile).toHaveTextContent('Główny')
    expect(tile).not.toHaveTextContent(/\bAddress\b/)
    expect(tile).not.toHaveTextContent(/\bPrimary\b/i)
  })

  it.each([
    ['en', enCustomers, 'Address', 'Primary'],
    ['pl', plCustomers, 'Adres', 'Główny'],
    ['de', deCustomers, 'Adresse', 'Primär'],
    ['es', esCustomers, 'Dirección', 'Principal'],
    ['ko', koCustomers, '주소', '기본'],
  ] as const)('defines labelFallback and primaryBadge in %s dictionary', (_locale, dict, expectedHeading, expectedPrimary) => {
    expect(dict['customers.people.detail.addresses.labelFallback']).toBe(expectedHeading)
    expect(dict['customers.people.detail.addresses.primaryBadge']).toBe(expectedPrimary)
  })
})
