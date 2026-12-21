/** @jest-environment jsdom */

import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { CrudForm } from '@open-mercato/ui/backend/CrudForm'
import { CustomDataSection } from '../detail/CustomDataSection'
import { RelationshipHealthLegacyAlert } from '../detail/RelationshipHealthLegacyAlert'
import {
  readLegacyRelationshipHealth,
  readLegacyRelationshipHealthState,
  resolveEffectiveRelationshipHealth,
  withoutLegacyRelationshipHealth,
} from '../detail/relationshipHealthDisplay'
import {
  buildCompanyEditPayload,
  buildCompanyPayload,
  buildPersonEditPayload,
  buildPersonPayload,
  createCompanyEditFields,
  createCompanyEditSchema,
  createCompanyFormGroups,
  createCompanyDaneFiremyGroups,
  createPersonEditSchema,
  createPersonFormGroups,
  createPersonPersonalDataGroups,
  mapCompanyOverviewToFormValues,
  mapPersonOverviewToFormValues,
  type CompanyEditFormValues,
} from '../formConfig'

const dict = {
  'customers.relationshipHealth.label': 'Relationship health',
  'customers.relationshipHealth.placeholder': 'Select relationship health',
  'customers.relationshipHealth.notReconciled': 'Not reconciled',
  'customers.relationshipHealth.legacyValue': 'Previous value “{{value}}”',
  'customers.relationshipHealth.useValue': 'Use this value',
  'customers.relationshipHealth.clearLegacy': 'Clear legacy value',
  'customers.relationshipHealth.clearPending': 'Pending clear',
  'customers.people.detail.inline.clear': 'Clear',
  'ui.forms.actions.cancel': 'Cancel',
  'ui.forms.actions.save': 'Save',
  'ui.forms.actions.edit': 'Edit',
}

const mockEntry = { value: 'monitor', label: 'Watch closely' }
const mockReadDictionary = jest.fn(async (..._args: unknown[]) => ({ entries: [mockEntry] }))
const mockCustomFields = {
  fields: [
    { id: 'cf_relationship_health', label: 'Old health', type: 'text' },
    { id: 'cf_region', label: 'Region', type: 'text' },
  ],
  definitions: [
    { key: 'relationship_health', label: 'Old health', kind: 'text', formEditable: true },
    { key: 'region', label: 'Region', kind: 'text', formEditable: true },
  ],
  metadata: { fieldsetsByEntity: {}, entitySettings: {} },
}

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}))
jest.mock('remark-gfm', () => ({ __esModule: true, default: {} }))
jest.mock('../detail/hooks/useCustomerDictionary', () => ({
  ensureCustomerDictionary: (...args: unknown[]) => mockReadDictionary(...args),
  useCustomerDictionary: () => ({ data: { map: { monitor: mockEntry } } }),
}))
jest.mock('@open-mercato/ui/backend/utils/customFieldForms', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/customFieldForms'),
  fetchCustomFieldFormStructure: async () => mockCustomFields,
  fetchCustomFieldFormFieldsWithDefinitions: async () => mockCustomFields,
}))
jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  InjectionSpot: () => null,
  useInjectionWidgets: () => ({ widgets: [], loading: false, error: null }),
  useInjectionSpotEvents: () => ({ triggerEvent: jest.fn(async () => ({ ok: true })) }),
}))
jest.mock('@open-mercato/ui/backend/injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false, error: null }),
}))
jest.mock('../AddressTiles', () => ({ CustomerAddressTiles: () => null }))
jest.mock('../detail/RolesSection', () => ({ RolesSection: () => null }))

const translate = (key: string) => dict[key as keyof typeof dict] ?? key
const company = {
  id: 'b576091f-2601-452e-8937-2e5dea0a7858', displayName: 'Acme',
  updatedAt: '2026-12-11T00:00:00.000Z', organizationId: 'org-1',
}
const person = { ...company, displayName: 'Ada Pace', firstName: 'Ada', lastName: 'Pace' }
const overview = {
  company, profile: null, tags: [], comments: [], activities: [], interactions: [], deals: [], todos: [], people: [],
  customFields: { relationship_health: 'monitor', region: 'West' },
}

describe('effective relationship health', () => {
  it.each([
    [' Customer tier ', 'old', 'Customer tier', 'native'],
    [' ', ' monitor ', 'monitor', 'legacy'],
    [null, 'retired', 'retired', 'legacy'],
    [undefined, ' ', null, null],
    [false, 0, '0', 'legacy'],
    [null, true, null, null],
    [null, ['at_risk', ' ', 'healthy'], 'at_risk, healthy', 'legacy'],
  ])('resolves %p and %p', (native, legacy, value, source) => {
    expect(resolveEffectiveRelationshipHealth({ native, legacy })).toEqual({ value, source })
  })

  it.each(['relationship_health', 'cf_relationship_health', 'cf:relationship_health'])('reads and removes only %s', (key) => {
    const values = { [key]: ' monitor ', region: 'West' }
    expect(readLegacyRelationshipHealth(values)).toBe('monitor')
    expect(withoutLegacyRelationshipHealth(values)).toEqual({ region: 'West' })
    expect(values[key]).toBe(' monitor ')
  })

  it.each([
    [' monitor ', { value: 'monitor', promotable: true }],
    [42, { value: '42', promotable: true }],
    [[' at_risk '], { value: 'at_risk', promotable: true }],
    ['x'.repeat(150), { value: 'x'.repeat(150), promotable: true }],
    ['x'.repeat(151), { value: 'x'.repeat(151), promotable: false }],
    [['at_risk', 'healthy'], { value: 'at_risk, healthy', promotable: false }],
    [[' ', null], null],
    [{ value: 'monitor' }, null],
  ] as const)('describes the legacy value %j and whether it can become native health', (legacy, expected) => {
    expect(readLegacyRelationshipHealthState({ cf_relationship_health: legacy })).toEqual(expected)
  })
})

describe('relationship health payloads', () => {
  it('omits empty create fields and submits normalized native selections', () => {
    expect(buildCompanyPayload(company)).not.toHaveProperty('relationshipHealth')
    expect(buildPersonPayload(person)).not.toHaveProperty('relationshipHealth')
    expect(buildCompanyPayload({ ...company, relationshipHealth: ' healthy ' }).relationshipHealth).toBe('healthy')
    expect(buildPersonPayload({ ...person, relationshipHealth: ' custom ' }).relationshipHealth).toBe('custom')
  })

  it.each([undefined, null, 'monitor', ' Monitor ', 'changed', ''] as const)('compares %p with the initial native value on both edit paths', (relationshipHealth) => {
    const initial = { initialRelationshipHealth: 'monitor' }
    const payloads = [
      buildCompanyEditPayload({ ...company, relationshipHealth }, null, 'en', initial),
      buildPersonEditPayload({ ...person, relationshipHealth }, null, initial),
    ]
    for (const payload of payloads) {
      if (relationshipHealth === 'changed') expect(payload.relationshipHealth).toBe('changed')
      else if (relationshipHealth === null || relationshipHealth === '') expect(payload.relationshipHealth).toBeNull()
      else expect(payload).not.toHaveProperty('relationshipHealth')
    }
  })

  it('uses the mapped native baseline after schema parsing, independently of the company mirror', () => {
    const record = { ...company, relationshipHealth: 'historical' }
    const companyValues = createCompanyEditSchema().parse(mapCompanyOverviewToFormValues({ ...overview, company: record }))
    const personValues = createPersonEditSchema().parse(mapPersonOverviewToFormValues({
      ...overview, person: record, profile: { id: 'profile', firstName: 'Ada', lastName: 'Pace' },
    }))
    for (const values of [companyValues, personValues]) {
      expect(values.relationshipHealth).toBe('historical')
      expect(values.updatedAt).toBe(company.updatedAt)
    }
    expect(buildCompanyEditPayload(companyValues)).not.toHaveProperty('relationshipHealth')
    expect(buildPersonEditPayload(personValues)).not.toHaveProperty('relationshipHealth')
    expect(buildCompanyEditPayload({ ...companyValues, relationshipHealth: null }).relationshipHealth).toBeNull()
    expect(buildPersonEditPayload({ ...personValues, relationshipHealth: 'monitor' }).relationshipHealth).toBe('monitor')
  })

  it('strips every legacy alias from companies and preserves tenant-defined person custom fields', () => {
    const fields = {
      relationship_health: 'old', cf_relationship_health: 'old', 'cf:relationship_health': 'old',
      cf_cf_relationship_health: 'old', 'cf_cf:relationship_health': 'old', cf_region: 'East',
    }
    expect(buildCompanyPayload({ ...company, ...fields }).customFields).toEqual({ region: 'East' })
    expect(buildCompanyEditPayload({ ...company, ...fields }).customFields).toEqual({ region: 'East' })
    expect(buildPersonPayload({ ...person, cf_relationship_health: 'other' }).customFields).toEqual({ relationship_health: 'other' })
    expect(buildCompanyPayload({ ...company, cf_relationship_health: 'old' })).not.toHaveProperty('customFields')
  })

  it('submits an explicit clear even when native health was initially empty', () => {
    expect(buildCompanyPayload({ ...company, clearLegacyRelationshipHealth: true }).relationshipHealth).toBeNull()
    expect(buildCompanyPayload({ ...company, relationshipHealth: null })).not.toHaveProperty('relationshipHealth')
  })
})

describe('relationship health controls', () => {
  it.each([createCompanyFormGroups, createCompanyDaneFiremyGroups, createPersonFormGroups, createPersonPersonalDataGroups])(
    'places health immediately after lifecycle in the configured group',
    (buildGroups) => {
      const fields = buildGroups(translate).find((group) => group.fields?.includes('lifecycleStage'))?.fields ?? []
      expect(fields[fields.indexOf('lifecycleStage') + 1]).toBe('relationshipHealth')
    },
  )

  it('shows the raw legacy token only when no native value is present', () => {
    const onChange = jest.fn()
    const { rerender } = renderWithProviders(<RelationshipHealthLegacyAlert legacy="old_tier" onChange={onChange} />, { dict })
    expect(screen.getByRole('alert')).toHaveTextContent('old_tier')
    rerender(<RelationshipHealthLegacyAlert native="healthy" legacy="old_tier" onChange={onChange} />)
    expect(screen.queryByRole('alert')).toBeNull()
    rerender(<RelationshipHealthLegacyAlert legacy=" " onChange={onChange} />)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(onChange).not.toHaveBeenCalled()
  })

  it.each([
    ['a value over the native limit', { legacy: 'x'.repeat(151) }],
    ['a multi-value legacy selection', { legacy: 'at_risk, healthy', promotable: false }],
  ])('offers only a clear for %s', (_case, props) => {
    const onChange = jest.fn()
    renderWithProviders(<RelationshipHealthLegacyAlert {...props} onChange={onChange} />, { dict })
    expect(screen.getByRole('alert')).toHaveTextContent('customers.relationshipHealth.legacyNotPromotable')
    expect(screen.queryByRole('button', { name: 'Use this value' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Clear legacy value' }))
    expect(onChange).toHaveBeenCalledWith(null)
  })

  it.each([['Use this value', 'monitor'], ['Clear legacy value', null]] as const)(
    'stages %s in the edit form until submit and suppresses only the routed legacy control',
    async (action, expected) => {
      const onSubmit = jest.fn()
      const fields = createCompanyEditFields(translate).filter((field) => field.id === 'relationshipHealth')
      const groups = createCompanyDaneFiremyGroups(translate).filter((group) => ['classification', 'customFields'].includes(group.id))
      const { container } = renderWithProviders(
        <CrudForm<CompanyEditFormValues>
          entityIds={['customers:customer_entity', 'customers:customer_company_profile']}
          fields={fields}
          groups={groups}
          schema={createCompanyEditSchema()}
          initialValues={mapCompanyOverviewToFormValues(overview)}
          onSubmit={async (values) => { onSubmit(buildCompanyEditPayload(values)) }}
        />,
        { dict },
      )
      expect(await screen.findByDisplayValue('West')).toBeVisible()
      expect(screen.queryByText('Old health')).toBeNull()
      expect(screen.getAllByRole('combobox')).toHaveLength(1)
      expect(screen.getByRole('alert')).toHaveTextContent('Watch closely')
      fireEvent.click(screen.getByRole('button', { name: action }))
      expect(onSubmit).not.toHaveBeenCalled()
      expect(screen.queryByRole('alert')).toBeNull()
      if (expected) expect(await screen.findByRole('combobox')).toHaveTextContent('Watch closely')
      else expect(screen.getByText('Pending clear')).toBeVisible()
      fireEvent.submit(container.querySelector('form')!)
      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
      expect(onSubmit.mock.calls[0][0]).toMatchObject({ relationshipHealth: expected, customFields: { region: 'West' } })
      expect(onSubmit.mock.calls[0][0].customFields).not.toHaveProperty('relationship_health')
    },
  )

  it('hides the legacy company control both before and after the shared custom data editor reloads its definitions', async () => {
    const { container } = renderWithProviders(
      <CustomDataSection
        title="Company data"
        hideLegacyRelationshipHealth
        entityIds={['customers:customer_entity', 'customers:customer_company_profile']}
        values={overview.customFields}
        onSubmit={jest.fn()}
      />,
      { dict },
    )
    expect(await screen.findByText('Region')).toBeVisible()
    expect(screen.queryByText('Old health')).toBeNull()
    fireEvent.click(screen.getByText('Region'))
    expect(await screen.findByDisplayValue('West')).toBeVisible()
    expect(container.querySelector('[data-crud-field-id="cf_relationship_health"]')).toBeNull()
    expect(screen.queryByText('Old health')).toBeNull()
  })
})
