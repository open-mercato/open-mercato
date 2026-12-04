/** @jest-environment jsdom */

import * as React from 'react'

let mockGrantedFeatures: string[] = []
let mockChromeReady = true
let mockChromeLoading = false
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({
    payload: mockChromeReady ? { grantedFeatures: mockGrantedFeatures } : null,
    isReady: mockChromeReady,
    isLoading: mockChromeLoading,
  }),
}))

jest.mock('../AddressFormatSettings', () => ({ AddressFormatSettings: () => <div data-testid="address-format-settings" /> }))
jest.mock('../PipelineSettings', () => ({ __esModule: true, default: () => <div data-testid="pipeline-settings" /> }))
jest.mock('../DictionarySortSettings', () => ({ __esModule: true, default: () => <div data-testid="dictionary-sort-settings" /> }))
jest.mock('../DictionarySettings', () => ({ __esModule: true, default: () => <div data-testid="dictionary-settings" /> }))
jest.mock('../CompanyLinkTypeSettings', () => ({ __esModule: true, default: () => <div data-testid="company-link-type-settings" /> }))

import { render, screen } from '@testing-library/react'
import CustomersConfigurationSections from '../CustomersConfigurationSections'

describe('CustomersConfigurationSections', () => {
  beforeEach(() => {
    mockChromeReady = true
    mockChromeLoading = false
  })

  it('hides the relationship types when the granted features failed to load', async () => {
    mockChromeReady = false
    mockGrantedFeatures = ['customers.companies.view']
    const { container } = render(<CustomersConfigurationSections />)
    expect(await screen.findByTestId('dictionary-settings')).toBeTruthy()
    expect(screen.queryByTestId('company-link-type-settings')).toBeNull()
    expect(container.querySelectorAll('section[aria-hidden="true"]')).toHaveLength(0)
  })

  it('keeps a placeholder for the relationship types while the granted features load', async () => {
    mockChromeReady = false
    mockChromeLoading = true
    mockGrantedFeatures = ['customers.companies.view']
    const { container } = render(<CustomersConfigurationSections />)
    expect(await screen.findByTestId('dictionary-settings')).toBeTruthy()
    expect(screen.queryByTestId('company-link-type-settings')).toBeNull()
    expect(container.querySelectorAll('section[aria-hidden="true"]')).toHaveLength(1)
  })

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
