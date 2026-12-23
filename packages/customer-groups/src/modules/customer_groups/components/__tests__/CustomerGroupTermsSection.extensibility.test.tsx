/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import type { CrudFormProps } from '@open-mercato/ui/backend/CrudForm'
import { updateCrud } from '@open-mercato/ui/backend/utils/crud'
import type {
  InjectionFieldWidget,
  ModuleInjectionTable,
} from '@open-mercato/shared/modules/widgets/injection'
import { InjectionPosition } from '@open-mercato/shared/modules/widgets/injection-position'
import type { ModuleInjectionWidgetEntry } from '@open-mercato/shared/modules/registry'
import {
  registerCoreInjectionTables,
  registerCoreInjectionWidgets,
  registerEnabledModuleIds,
} from '@open-mercato/shared/modules/widgets/injection-loader'
import {
  registerComponentOverrides,
  type ComponentOverride,
} from '@open-mercato/shared/modules/widgets/component-registry'
import {
  CustomerGroupTermsSection,
  type CustomerGroupTermsDTO,
} from '../CustomerGroupTermsSection'
import extensionPoints from '../../extension-points'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }),
  usePathname: () => '/backend/customer-groups/group-1/edit',
  useSearchParams: () => new URLSearchParams(),
}))

const mockChrome = { grantedFeatures: ['customer_groups.*', 'extension.*'] }

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({
    payload: mockChrome,
    isReady: true,
  }),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: async () => true, ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/fields/registry', () => ({
  loadGeneratedFieldRegistrations: async () => {},
}))

jest.mock('@open-mercato/ui/backend/utils/customFieldForms', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/customFieldForms'),
  fetchCustomFieldFormStructure: async () => ({ definitions: [], metadata: {} }),
}))

jest.mock('@open-mercato/ui/backend/utils/customFieldDefs', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/customFieldDefs'),
  fetchCustomFieldDefs: async () => [],
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  updateCrud: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('../CustomerGroupTermsPriceKindField', () => ({
  CustomerGroupTermsPriceKindField: () => <div data-testid="mock-price-kind-field" />,
}))

jest.mock('@open-mercato/ui/backend/inputs/LookupPickers', () => ({
  LookupMultiPicker: () => <div data-testid="mock-lookup-multi-picker" />,
}))

const TERMS_SPOT = extensionPoints.hosts.customerGroupTermsForm.spotId
const TERMS_FIELDS_SPOT = `${TERMS_SPOT}:fields`

const storedTerms: CustomerGroupTermsDTO = {
  id: 'terms-1',
  groupId: 'group-1',
  organizationId: null,
  tenantId: 'tenant-1',
  priceKindId: null,
  paymentTermsDays: 30,
  allowPurchaseOnAccount: true,
  defaultCreditLimit: null,
  creditCurrencyCode: null,
  approvalRequiredAbove: null,
  minOrderValue: null,
  termsCurrencyCode: 'EUR',
  approvalPolicy: 'buyer',
  allowQuoteRequests: true,
  requiresPoNumber: false,
  assortmentScope: null,
  metadata: null,
  createdAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-09-02T00:00:00.000Z',
}

function registerFieldWidgets(widgets: InjectionFieldWidget[], table: ModuleInjectionTable) {
  const entries: ModuleInjectionWidgetEntry[] = widgets.map((widget) => ({
    moduleId: 'custom_b2b',
    key: widget.metadata.id,
    widgetId: widget.metadata.id,
    source: 'package',
    loader: async () => widget,
  }))
  registerCoreInjectionWidgets(entries)
  registerCoreInjectionTables([{ moduleId: 'custom_b2b', table }], entries)
  registerEnabledModuleIds(['customer_groups', 'custom_b2b'])
}

function clearRegistries() {
  registerCoreInjectionWidgets([])
  registerCoreInjectionTables([], [])
  registerEnabledModuleIds([])
  registerComponentOverrides([])
}

function getRenderedFieldIds(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll<HTMLElement>('[data-crud-field-id]')).map(
    (node) => node.getAttribute('data-crud-field-id') ?? '',
  )
}

describe('CustomerGroupTermsSection real CrudForm extensibility (#11694)', () => {
  const updateCrudMock = updateCrud as jest.Mock

  beforeEach(() => {
    updateCrudMock.mockReset()
    updateCrudMock.mockResolvedValue({ result: { terms: storedTerms } })
    clearRegistries()
  })

  afterEach(async () => {
    await act(async () => {
      clearRegistries()
    })
  })

  it('exposes the terms CrudForm handle, lets a module add a field next to paymentTermsDays, and finishes onAfterSave before remounting via onSaved', async () => {
    const lifecycleOrder: string[] = []
    const onLoad = jest.fn(() => {
      lifecycleOrder.push('onLoad')
    })
    const onBeforeSave = jest.fn(async () => {
      lifecycleOrder.push('onBeforeSave')
      return { ok: true }
    })
    const onAfterSave = jest.fn(async () => {
      lifecycleOrder.push('onAfterSave:start')
      await new Promise((resolve) => setTimeout(resolve, 25))
      lifecycleOrder.push('onAfterSave:end')
    })
    const widget: InjectionFieldWidget = {
      metadata: { id: 'custom_b2b.payment-condition' },
      fields: [
        {
          id: 'companyPaymentCondition',
          label: 'Company payment condition',
          type: 'text',
          group: 'terms',
          placement: { position: InjectionPosition.After, relativeTo: 'paymentTermsDays' },
        },
      ],
      eventHandlers: {
        onLoad,
        onBeforeSave,
        onAfterSave,
      },
    }
    registerFieldWidgets([widget], {
      [TERMS_FIELDS_SPOT]: 'custom_b2b.payment-condition',
    })

    const onSavedSpy = jest.fn()
    function StatefulHost() {
      const [currentTerms, setCurrentTerms] = React.useState<CustomerGroupTermsDTO | null>(null)
      return (
        <CustomerGroupTermsSection
          groupId="group-1"
          terms={currentTerms}
          loading={false}
          canManage
          onSaved={(next) => {
            lifecycleOrder.push('onSaved')
            onSavedSpy(next)
            setCurrentTerms(next)
          }}
        />
      )
    }

    const { container } = renderWithProviders(<StatefulHost />)

    fireEvent.click(screen.getByRole('button', { name: 'Set terms for this group' }))

    expect(
      container.querySelector(`[data-component-handle="${TERMS_SPOT}"]`),
    ).toBeInTheDocument()

    const injectedInput = await screen.findByLabelText('Company payment condition')
    const fieldIds = getRenderedFieldIds(container)
    expect(fieldIds.indexOf('companyPaymentCondition')).toBe(
      fieldIds.indexOf('paymentTermsDays') + 1,
    )

    fireEvent.change(injectedInput, { target: { value: 'Net 30 EOM' } })
    fireEvent.submit(container.querySelector('form')!)

    await waitFor(() => expect(updateCrudMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(onSavedSpy).toHaveBeenCalledWith(storedTerms))
    await waitFor(() => expect(onLoad).toHaveBeenCalledTimes(2))

    expect(lifecycleOrder.indexOf('onAfterSave:end')).toBeLessThan(
      lifecycleOrder.indexOf('onSaved'),
    )
    expect(lifecycleOrder.indexOf('onSaved')).toBeLessThan(
      lifecycleOrder.lastIndexOf('onLoad'),
    )

    expect(onBeforeSave).toHaveBeenCalledWith(
      expect.objectContaining({
        groupId: 'group-1',
        companyPaymentCondition: 'Net 30 EOM',
      }),
      expect.objectContaining({
        entityId: 'customer_groups:customer_group_terms',
        resourceKind: 'customer_groups:customer_group_terms',
        operation: 'create',
      }),
    )
    expect(onAfterSave).toHaveBeenCalledWith(
      expect.objectContaining({
        groupId: 'group-1',
        companyPaymentCondition: 'Net 30 EOM',
      }),
      expect.objectContaining({
        resourceId: storedTerms.id,
        recordId: storedTerms.id,
      }),
    )

    const payload = updateCrudMock.mock.calls[0][1] as Record<string, unknown>
    expect(Object.prototype.hasOwnProperty.call(payload, 'companyPaymentCondition')).toBe(false)
  })

  it('omits hidden numeric/decimal fields from PUT while still sending null when a visible numeric field is cleared', async () => {
    const termsWithNumbers: CustomerGroupTermsDTO = {
      ...storedTerms,
      paymentTermsDays: 30,
      defaultCreditLimit: 5000,
      defaultCreditLimitExact: '5000',
      approvalRequiredAbove: 1000,
      approvalRequiredAboveExact: '1000',
      minOrderValue: 50,
      minOrderValueExact: '50',
    }
    const hideNumericWidget: InjectionFieldWidget = {
      metadata: { id: 'custom_b2b.hide-numeric-fields' },
      fields: [
        {
          id: 'defaultCreditLimit',
          label: 'Default credit limit',
          type: 'text',
          group: 'terms',
          visibleWhen: () => false,
        },
        {
          id: 'approvalRequiredAbove',
          label: 'Approval required above',
          type: 'text',
          group: 'terms',
          visibleWhen: () => false,
        },
        {
          id: 'minOrderValue',
          label: 'Minimum order value',
          type: 'text',
          group: 'terms',
          visibleWhen: () => false,
        },
      ],
    }
    registerFieldWidgets([hideNumericWidget], {
      [TERMS_FIELDS_SPOT]: 'custom_b2b.hide-numeric-fields',
    })

    const { container } = renderWithProviders(
      <CustomerGroupTermsSection
        groupId="group-1"
        terms={termsWithNumbers}
        loading={false}
        canManage
        onSaved={() => {}}
      />,
    )

    await waitFor(() => {
      expect(container.querySelector('[data-crud-field-id="paymentTermsDays"] input')).toBeInTheDocument()
      expect(container.querySelector('[data-crud-field-id="defaultCreditLimit"]')).toBeNull()
      expect(container.querySelector('[data-crud-field-id="approvalRequiredAbove"]')).toBeNull()
      expect(container.querySelector('[data-crud-field-id="minOrderValue"]')).toBeNull()
    })

    const paymentInput = container.querySelector<HTMLInputElement>('[data-crud-field-id="paymentTermsDays"] input')!
    fireEvent.change(paymentInput, { target: { value: '' } })
    fireEvent.submit(container.querySelector('form')!)

    await waitFor(() => expect(updateCrudMock).toHaveBeenCalledTimes(1))
    const payload = updateCrudMock.mock.calls[0][1] as Record<string, unknown>
    expect(payload.paymentTermsDays).toBeNull()
    expect(Object.prototype.hasOwnProperty.call(payload, 'defaultCreditLimit')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(payload, 'approvalRequiredAbove')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(payload, 'minOrderValue')).toBe(false)
  })

  it('lets a module hide allowQuoteRequests via field injection without failing validation or clobbering it', async () => {
    const hideWidget: InjectionFieldWidget = {
      metadata: { id: 'custom_b2b.hide-quote-requests' },
      fields: [
        {
          id: 'allowQuoteRequests',
          label: 'Allow quote requests',
          type: 'text',
          group: 'terms',
          visibleWhen: () => false,
        },
      ],
    }
    registerFieldWidgets([hideWidget], {
      [TERMS_FIELDS_SPOT]: 'custom_b2b.hide-quote-requests',
    })

    const { container } = renderWithProviders(
      <CustomerGroupTermsSection
        groupId="group-1"
        terms={storedTerms}
        loading={false}
        canManage
        onSaved={() => {}}
      />,
    )

    await waitFor(() => {
      expect(container.querySelector('[data-crud-field-id="paymentTermsDays"]')).toBeInTheDocument()
      expect(container.querySelector('[data-crud-field-id="allowQuoteRequests"]')).toBeNull()
    })

    fireEvent.submit(container.querySelector('form')!)

    await waitFor(() => expect(updateCrudMock).toHaveBeenCalledTimes(1))
    const payload = updateCrudMock.mock.calls[0][1] as Record<string, unknown>
    expect(Object.prototype.hasOwnProperty.call(payload, 'allowQuoteRequests')).toBe(false)
    expect(payload.paymentTermsDays).toBe(30)
  })

  it('lets a module hide and reorder fields via propsTransform targeting the terms CrudForm handle', async () => {
    const override: ComponentOverride<CrudFormProps<Record<string, unknown>>> = {
      target: { componentId: TERMS_SPOT },
      priority: 10,
      propsTransform: (props) => ({
        ...props,
        fields: props.fields.filter((field) => field.id !== 'allowQuoteRequests'),
        groups: props.groups?.map((group) => {
          if (group.id !== 'terms') return group
          const filtered = (group.fields ?? []).filter(
            (entry) => (typeof entry === 'string' ? entry : entry.id) !== 'allowQuoteRequests',
          )
          const withoutPo = filtered.filter(
            (entry) => (typeof entry === 'string' ? entry : entry.id) !== 'requiresPoNumber',
          )
          const paymentIndex = withoutPo.findIndex(
            (entry) => (typeof entry === 'string' ? entry : entry.id) === 'paymentTermsDays',
          )
          const reordered = [
            ...withoutPo.slice(0, paymentIndex),
            'requiresPoNumber',
            ...withoutPo.slice(paymentIndex),
          ]
          return { ...group, fields: reordered }
        }),
      }),
    }
    registerComponentOverrides([override as ComponentOverride])

    const { container } = renderWithProviders(
      <CustomerGroupTermsSection
        groupId="group-1"
        terms={storedTerms}
        loading={false}
        canManage
        onSaved={() => {}}
      />,
    )

    await waitFor(() => {
      expect(container.querySelector('[data-crud-field-id="requiresPoNumber"]')).toBeInTheDocument()
    })

    const fieldIds = getRenderedFieldIds(container)
    expect(fieldIds).not.toContain('allowQuoteRequests')
    expect(fieldIds.indexOf('requiresPoNumber')).toBeLessThan(fieldIds.indexOf('paymentTermsDays'))

    fireEvent.submit(container.querySelector('form')!)
    await waitFor(() => expect(updateCrudMock).toHaveBeenCalledTimes(1))
    const payload = updateCrudMock.mock.calls[0][1] as Record<string, unknown>
    expect(payload.paymentTermsDays).toBe(30)
    expect(payload.allowQuoteRequests).toBe(true)
  })
})
