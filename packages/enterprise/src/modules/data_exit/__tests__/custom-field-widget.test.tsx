/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import CustomFieldPrivacyIdentifierWidget, {
  resetIdentifierKindsCacheForTests,
} from '../widgets/injection/custom-field-privacy-identifier/widget.client'
import injectionTable from '../widgets/injection-table'
import widgetModule from '../widgets/injection/custom-field-privacy-identifier/widget'
import subjectMenuWidget from '../widgets/injection/subject-export-menu/widget'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'

if (typeof window !== 'undefined') {
  if (!Element.prototype.hasPointerCapture) {
    Element.prototype.hasPointerCapture = () => false
  }
  if (!Element.prototype.releasePointerCapture) {
    Element.prototype.releasePointerCapture = () => undefined
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => undefined
  }
}

describe('CustomFieldPrivacyIdentifierWidget', () => {
  beforeEach(() => {
    resetIdentifierKindsCacheForTests()
    jest.clearAllMocks()
    ;(apiCall as jest.Mock).mockResolvedValue({
      ok: true,
      status: 200,
      result: {
        items: [
          { kind: 'email', label: 'Email' },
          { kind: 'national_id', label: 'National ID' },
          { kind: 'loyalty.card_number', label: 'Loyalty card' },
        ],
      },
    })
  })

  it('registers on the custom_field_definition fields injection spot gated by data_exit.subject_export', () => {
    expect(injectionTable['crud-form:entities:custom_field_definition:fields']).toEqual([
      {
        widgetId: 'data_exit.injection.custom-field-privacy-identifier',
        priority: 40,
      },
    ])
    expect(widgetModule.metadata.id).toBe('data_exit.injection.custom-field-privacy-identifier')
    expect(widgetModule.metadata.features).toEqual(['data_exit.subject_export'])
  })

  it('registers GDPR subject export directly in the settings sidebar gated by data_exit.subject_export', () => {
    expect(injectionTable['menu:sidebar:settings']).toEqual([
      {
        widgetId: 'data_exit.injection.subject-export-menu',
        priority: 40,
      },
    ])
    expect(subjectMenuWidget.metadata.id).toBe('data_exit.injection.subject-export-menu')
    expect(subjectMenuWidget.metadata.features).toEqual(['data_exit.subject_export'])
    expect(subjectMenuWidget.menuItems).toEqual([
      expect.objectContaining({
        id: 'backend-config-data-exit-subject',
        href: '/backend/config/data-exit/subject',
        labelKey: 'data_exit.subject.nav',
        groupId: 'data_exit.settings.section',
        features: ['data_exit.subject_export'],
      }),
    ])
  })

  it('renders nothing for unsupported field kinds when no identifier is set', () => {
    const { container } = renderWithProviders(
      <CustomFieldPrivacyIdentifierWidget
        context={{
          entityId: 'customers:customer_entity',
          definition: { key: 'is_vip', kind: 'boolean', configJson: {} },
          onChange: jest.fn(),
        }}
      />,
    )
    expect(container.firstChild).toBeNull()
    expect(apiCall).not.toHaveBeenCalled()
  })

  it('selects and clears privacyIdentifierKind via context.onChange', async () => {
    const onChange = jest.fn()
    renderWithProviders(
      <CustomFieldPrivacyIdentifierWidget
        context={{
          entityId: 'customers:customer_entity',
          definition: {
            key: 'pesel',
            kind: 'text',
            configJson: { label: 'PESEL', encrypted: true },
          },
          onChange,
        }}
      />,
    )

    const trigger = await screen.findByRole('combobox', { name: 'GDPR subject identifier' })
    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(1))

    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false })
    fireEvent.click(trigger)

    const nationalIdOption = await screen.findByRole('option', { name: /National ID \(national_id\)/i })
    fireEvent.pointerDown(nationalIdOption)
    fireEvent.click(nationalIdOption)

    expect(onChange).toHaveBeenCalledWith({
      configJson: {
        label: 'PESEL',
        encrypted: true,
        privacyIdentifierKind: 'national_id',
      },
    })
  })

  it('clears privacyIdentifierKind when Not a subject identifier is chosen', async () => {
    const onChange = jest.fn()
    renderWithProviders(
      <CustomFieldPrivacyIdentifierWidget
        context={{
          entityId: 'customers:customer_entity',
          definition: {
            key: 'pesel',
            kind: 'text',
            configJson: { encrypted: true, privacyIdentifierKind: 'national_id' },
          },
          onChange,
        }}
      />,
    )

    const trigger = await screen.findByRole('combobox', { name: 'GDPR subject identifier' })
    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(1))
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false })
    fireEvent.click(trigger)

    const noneOption = await screen.findByRole('option', { name: 'Not a subject identifier' })
    fireEvent.pointerDown(noneOption)
    fireEvent.click(noneOption)

    expect(onChange).toHaveBeenCalledWith({
      configJson: {
        encrypted: true,
      },
    })
  })

  it('renders on customers:customer_person_profile and hides on non-subject entities when unset (#12007)', async () => {
    const onChange = jest.fn()
    const { container, rerender } = renderWithProviders(
      <CustomFieldPrivacyIdentifierWidget
        context={{
          entityId: 'catalog:catalog_product',
          definition: { key: 'sku', kind: 'text', configJson: {} },
          onChange,
        }}
      />,
    )
    expect(container.firstChild).toBeNull()
    expect(apiCall).not.toHaveBeenCalled()

    rerender(
      <CustomFieldPrivacyIdentifierWidget
        context={{
          entityId: 'customers:customer_person_profile',
          definition: { key: 'pesel', kind: 'text', configJson: { label: 'PESEL' } },
          onChange,
        }}
      />,
    )
    expect(await screen.findByRole('combobox', { name: 'GDPR subject identifier' })).toBeTruthy()
  })

  it('still renders on a non-subject entity when privacyIdentifierKind was previously set so it can be cleared', async () => {
    renderWithProviders(
      <CustomFieldPrivacyIdentifierWidget
        context={{
          entityId: 'catalog:catalog_product',
          definition: {
            key: 'legacy_code',
            kind: 'text',
            configJson: { privacyIdentifierKind: 'national_id' },
          },
          onChange: jest.fn(),
        }}
      />,
    )
    expect(await screen.findByRole('combobox', { name: 'GDPR subject identifier' })).toBeTruthy()
  })
})
