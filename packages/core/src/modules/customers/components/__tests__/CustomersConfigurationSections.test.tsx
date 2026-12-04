/** @jest-environment jsdom */

import * as React from 'react'

let mockGrantedFeatures: string[] = []
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures: mockGrantedFeatures }, isReady: true }),
}))

jest.mock('../AddressFormatSettings', () => ({ AddressFormatSettings: () => <div data-testid="address-format-settings" /> }))
jest.mock('../PipelineSettings', () => ({ __esModule: true, default: () => <div data-testid="pipeline-settings" /> }))
jest.mock('../DictionarySortSettings', () => ({ __esModule: true, default: () => <div data-testid="dictionary-sort-settings" /> }))
jest.mock('../DictionarySettings', () => ({ __esModule: true, default: () => <div data-testid="dictionary-settings" /> }))
jest.mock('../CompanyLinkTypeSettings', () => ({ __esModule: true, default: () => <div data-testid="company-link-type-settings" /> }))

import { render, screen } from '@testing-library/react'
import CustomersConfigurationSections from '../CustomersConfigurationSections'

describe('CustomersConfigurationSections', () => {
  it('shows the relationship types to a user who can view companies', async () => {
    mockGrantedFeatures = ['customers.settings.manage', 'customers.companies.view']
    render(<CustomersConfigurationSections />)
    expect(await screen.findByTestId('company-link-type-settings')).toBeTruthy()
  })

  it('honours a wildcard grant for the relationship types', async () => {
    mockGrantedFeatures = ['customers.*']
    render(<CustomersConfigurationSections />)
    expect(await screen.findByTestId('company-link-type-settings')).toBeTruthy()
  })

  it('hides the relationship types from a user who cannot view companies', async () => {
    mockGrantedFeatures = ['customers.settings.manage', 'customers.people.view']
    render(<CustomersConfigurationSections />)
    expect(await screen.findByTestId('dictionary-settings')).toBeTruthy()
    expect(screen.queryByTestId('company-link-type-settings')).toBeNull()
  })
})
