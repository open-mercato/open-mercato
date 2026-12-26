/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { render, screen } from '@testing-library/react'
import { StudioHeader } from '../StudioHeader'
import type { StudioModelInfo } from '../tabs/types'

let mockCanViewCatalog = true
jest.mock('../useCanViewCatalog', () => ({ useCanViewCatalog: () => mockCanViewCatalog }))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string, params?: Record<string, string | number>) => {
    const text = fallback ?? key
    return params ? text.replace(/\{(\w+)\}/g, (_match, name: string) => String(params[name] ?? '')) : text
  },
}))

let mockLabels = { product: null as string | null, priceKind: null as string | null, organizationRequired: false }
jest.mock('../useCatalogLabels', () => ({ useCatalogLabels: () => mockLabels }))

const MODEL: StudioModelInfo = {
  id: 'model-1',
  title: 'Telehandler',
  modelKey: 'th-3510',
  productId: 'product-1',
  currencyCode: 'EUR',
  latestVersion: null,
  hasUnpublishedChanges: true,
}

function renderHeader(model: StudioModelInfo, localDirty = false, modelMissing = false, dirty = false) {
  return render(
    <StudioHeader
      model={model}
      priceKindId={null}
      dirty={dirty}
      localDirty={localDirty}
      canSave={!modelMissing}
      modelMissing={modelMissing}
      busy={null}
      onDiscard={jest.fn()}
      onSave={jest.fn()}
      onValidate={jest.fn()}
      onPublish={jest.fn()}
    />,
  )
}

describe('StudioHeader', () => {
  beforeEach(() => {
    mockCanViewCatalog = true
    mockLabels = { product: null, priceKind: null, organizationRequired: false }
  })

  it('asks for one organization and blocks Save, Validate and Publish while all organizations are selected', () => {
    mockLabels = { product: 'Pump', priceKind: null, organizationRequired: true }
    renderHeader(MODEL, false, false, true)
    expect(screen.getByText('Select one organization in the top bar to save, validate or publish this model.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Save draft' }).hasAttribute('disabled')).toBe(true)
    renderHeader(MODEL)
    for (const name of ['Validate', 'Publish']) {
      expect(screen.getAllByRole('button', { name }).every((button) => button.hasAttribute('disabled'))).toBe(true)
    }
  })

  it('shows a neutral placeholder instead of the product and price kind ids it cannot read', () => {
    renderHeader(MODEL)
    expect(screen.getAllByText('Unknown')).toHaveLength(2)
    expect(screen.queryByText('product-1')).toBeNull()
  })

  it('disables Validate and Publish and names the missing feature without catalog.products.view', () => {
    mockCanViewCatalog = false
    renderHeader(MODEL)
    expect(screen.getByText('Validate and Publish need permission to view catalog products.')).toBeTruthy()
    for (const name of ['Validate', 'Publish']) {
      expect(screen.getByRole('button', { name }).hasAttribute('disabled')).toBe(true)
    }
  })

  it('links to the latest published version', () => {
    renderHeader({ ...MODEL, latestVersion: { id: 'v-2', version: 2, hash: 'h', publishedAt: '2026-11-01T10:00:00.000Z' } })
    expect(screen.getByRole('link', { name: 'View published v2' }).getAttribute('href')).toBe(
      '/backend/product_configurator/models/model-1/versions/v-2',
    )
  })

  it('asks to finish the open editor and keeps Save draft, Validate and Publish disabled meanwhile', () => {
    renderHeader(MODEL, true)
    expect(screen.getByText('Save or cancel the open editor first.')).toBeTruthy()
    for (const name of ['Save draft', 'Validate', 'Publish']) {
      expect(screen.getByRole('button', { name }).hasAttribute('disabled')).toBe(true)
    }
  })

  it('disables every action that needs the model once it was deleted', () => {
    renderHeader(MODEL, false, true)
    for (const name of ['Save draft', 'Validate', 'Publish']) {
      expect(screen.getByRole('button', { name }).hasAttribute('disabled')).toBe(true)
    }
  })

  it('has no version link before the first publish', () => {
    renderHeader(MODEL)
    expect(screen.queryByRole('link')).toBeNull()
  })
})
